import * as htmlparser2 from 'htmlparser2';
import { Logger } from '../Logger';
import { debugBreak } from './DevelopmentHelper';
import { ParserInterface } from './ParserInterface';

type ProcessorFrame = { tag: XmlTag; processor: XmlTagProcessor; nesting: number };
type XmlTagFrame = XmlTag & { _text: string };

export class XmlParser implements ParserInterface {
  private readonly htmlParser: htmlparser2.Parser;
  private sequentialP = Promise.resolve();
  private readonly endP: Promise<void>;
  private readonly endPResolver: () => void;
  private readonly rootTag = { name: '<root>', attribs: {}, _text: '' };
  private readonly tagStack: XmlTagFrame[] = [this.rootTag];
  private readonly xmlTagProcessorStack: ProcessorFrame[] = [];
  private topTagProcessor: ProcessorFrame;
  private _streamEnded = false;
  private _abandoned = false;

  constructor(
    private readonly log: Logger,
    processor: XmlTagProcessor,
    onerrorCb: (error: Error) => void,
  ) {
    {
      let resolver: () => void;
      this.endP = new Promise<void>(resolve => (resolver = resolve));
      this.endPResolver = resolver!;
    }
    this.htmlParser = new htmlparser2.Parser(
      {
        onopentag: (name: string, attribs: Record<string, string>): void => {
          this._enqueue(async () => {
            // flush ontext
            if (this.tagStack.length) {
              const prevTag = this.tagStack[this.tagStack.length - 1];
              const top = this.topTagProcessor.processor;
              if (top.ontext) {
                const trimmedText = prevTag._text.trim();
                if (trimmedText) await this._safe(() => top.ontext!(trimmedText, prevTag));
              }
              prevTag._text = '';
            }

            const tag = { name, attribs, _text: '' };
            this.log.trace('onopentag', tag);
            this.tagStack.push(tag);

            const top = this.topTagProcessor.processor;
            const processor = top.onopentag ? await this._safe(() => top.onopentag!(tag)) : undefined;
            if (processor) {
              this.xmlTagProcessorStack.push(this.topTagProcessor);
              this.topTagProcessor = { tag, processor, nesting: 0 };
              if (processor.begin) await this._safe(() => processor.begin!(tag));
            } else {
              if (this.topTagProcessor.tag.name === name) this.topTagProcessor.nesting++;
            }
          });
        },
        onclosetag: (name: string, isImplied: boolean): void => {
          // the output ended inside this element (e.g. the process crashed or was killed):
          // leave its processor unfinished so the caller can find it in `parserStack`
          if (isImplied && this._streamEnded) {
            this._abandoned = true;
            return;
          }

          this._enqueue(async () => {
            this.log.trace('onclosetag', name);
            const tag = this.tagStack.pop();

            if (tag?.name !== name) {
              debugger; // eslint-disable-line
              throw Error('onclosetag: tag mismatch');
            }

            // flush ontext
            const top = this.topTagProcessor.processor;
            if (top.ontext) {
              const trimmedText = tag._text.trim();
              if (trimmedText) await this._safe(() => top.ontext!(trimmedText, tag));
            }

            if (this.topTagProcessor.tag.name === name && --this.topTagProcessor.nesting < 0) {
              if (top.end) await this._safe(() => top.end!());

              if (this.xmlTagProcessorStack.length === 0) {
                debugger; // eslint-disable-line
                const error = Error('onclosetag should have at least the root');
                this.log.exceptionS(error, this);
                throw error;
              }

              this.topTagProcessor = this.xmlTagProcessorStack.pop()!;
            } else {
              if (top.onclosetag) await this._safe(() => top.onclosetag!(tag));
            }
          });
        },
        onend: () => {
          this.sequentialP = this.sequentialP
            .then(async () => {
              this.log.trace('onend');

              if (this._abandoned) {
                this.log.info(
                  'output ended inside an element',
                  this.tagStack.map(t => t.name),
                );
                return;
              }

              if (this.xmlTagProcessorStack.length !== 0) {
                debugBreak();
                this.log.warn('onend should not have more processors unless the parser was abandoned', this);
              }

              const top = this.topTagProcessor.processor;
              if (top.ontext) {
                const trimmedText = this.rootTag._text.trim();
                if (trimmedText) await this._safe(() => top.ontext!(trimmedText, this.rootTag));
              }
              if (top.end) await this._safe(() => top.end!());
            })
            .catch(reason => this.log.exceptionS(reason))
            .finally(this.endPResolver);
        },
        ontext: (dataStr: string): void => {
          this._enqueue(() => {
            const dataTrimmed = dataStr.trim();
            if (dataTrimmed === '') return;
            this.log.trace('ontext', dataTrimmed);
            const currTag = this.tagStack[this.tagStack.length - 1];
            currTag._text += dataStr;
          });
        },
        onerror: (error: Error): void => {
          this.log.errorS('onerror', error);
          onerrorCb(error);
        },
      },
      { xmlMode: true },
    );

    this.topTagProcessor = { tag: this.rootTag, processor, nesting: 0 };
  }

  writeStdErr(data: string): Promise<boolean> {
    const p = this.sequentialP.then(async () => {
      let tag = this.topTagProcessor;
      for (let i = this.xmlTagProcessorStack.length - 1; tag.processor.onstderr === undefined && i >= 0; --i) {
        tag = this.xmlTagProcessorStack[i];
      }

      const onstderr = tag.processor.onstderr;
      if (onstderr) {
        await this._safe(() => onstderr.call(tag.processor, data, this.tagStack[this.tagStack.length - 1]));
        return true;
      } else {
        return false;
      }
    });
    this.sequentialP = p.then(
      () => {},
      e => this.log.exceptionS(e),
    );
    return p;
  }

  /** a failing step must not break the chain: the rest of the output still has to be processed */
  private _enqueue(step: () => void | Promise<void>): void {
    this.sequentialP = this.sequentialP.then(step).catch(e => this.log.exceptionS(e));
  }

  /** a failing processor callback must not leave the processor stack inconsistent */
  private async _safe<T>(f: () => T | PromiseLike<T>): Promise<T | undefined> {
    try {
      return await f();
    } catch (e) {
      this.log.exceptionS(e);
      return undefined;
    }
  }

  write(data: string): void {
    this.htmlParser.write(data);
  }

  async end(): Promise<void> {
    this._streamEnded = true;
    this.htmlParser.end();
    await this.endP;
  }

  /**
   * The processors of the open elements, outermost first. After `end()` it is only non-trivial if
   * the output ended inside an element.
   */
  get parserStack(): XmlTagProcessor[] {
    return [...this.xmlTagProcessorStack, this.topTagProcessor].map(x => x.processor);
  }
}

export interface XmlTag {
  name: string;
  attribs: Record<string, string>;
}

export interface XmlTagProcessor {
  begin?(tag: XmlTag): void | Promise<void>;
  end?(): void | Promise<void>;

  /**
   * If returns with XmlTagProcessor then it will be used for this tag and it's children.
   * In this case the onclosetag won't be called for the tag;
   */
  onopentag?(tag: XmlTag): void | XmlTagProcessor | PromiseLike<void | XmlTagProcessor>;
  onclosetag?(tag: XmlTag): void;

  ontext?(dataTrimmed: string, parentTag: XmlTag): void | Promise<void>;
  onstderr?(data: string, parentTag: XmlTag): void | Promise<void>;
}

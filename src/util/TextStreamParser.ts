import { Logger } from '../Logger';
import { debugBreak } from './DevelopmentHelper';
import { ParserInterface } from './ParserInterface';

export class TextStreamParser implements ParserInterface {
  constructor(
    private readonly log: Logger,
    rootProcessor: RootLineProcessor,
    private readonly handleStdErr = true,
  ) {
    this.topProcessor = rootProcessor;
  }

  // a read index instead of `shift()`: that is O(n) for big arrays
  private lines: string[] = [];
  private linesIndex = 0; // the lines before it have been processed
  private lastLine = '';

  private sequentialP = Promise.resolve();
  private readonly processorStack: LineProcessor[] = [];
  private topProcessor: LineProcessor;

  async end(): Promise<void> {
    if (this.lastLine) {
      this.lines.push(this.lastLine);
    }
    this.lastLine = '';

    this._process();

    await this.sequentialP;

    if (this.topProcessor.end) await this.topProcessor.end();

    while (this.processorStack.length) {
      const p = this.processorStack.pop()!;
      if (p.end) await p.end();
    }
  }

  write(data: string): void {
    if (data) {
      const lines = data.split(/\r?\n/); // has at least 1 element

      lines[0] = this.lastLine + lines[0];
      // a "\r\n" was split between the previous chunk and this one
      if (lines.length > 1 && lines[0].endsWith('\r')) lines[0] = lines[0].substring(0, lines[0].length - 1);

      this.lastLine = lines.pop()!; // has at least 1 element

      // not `push(...lines)`: that throws a RangeError for a huge number of lines
      for (const line of lines) this.lines.push(line);

      if (lines.length) this._process();
    }
  }

  writeStdErr(data: string): Promise<boolean> {
    if (this.handleStdErr) this.write(data);
    return Promise.resolve(this.handleStdErr);
  }

  private _process(): void {
    this.sequentialP = this.sequentialP
      .then(async () => {
        while (this.linesIndex < this.lines.length) {
          const line = this.lines[this.linesIndex++];
          const result = await this.topProcessor.online(line);

          if (typeof result === 'boolean') {
            if (this.processorStack.length) {
              if (this.topProcessor.end) await this.topProcessor.end();
              this.topProcessor = this.processorStack.pop()!;
              if (!result) {
                // putting back because the popped processor should process it too
                this.linesIndex--;
              }
            } else {
              debugBreak();
              this.log.error('rootProcessor should not be dropped');
            }
          } else if (result === undefined) {
            // skip: the line was processed
          } else {
            this.processorStack.push(this.topProcessor);
            this.topProcessor = result;
            if (result.begin) await result.begin(line);
          }
        }
        // everything has been processed: the memory can be released
        this.lines = [];
        this.linesIndex = 0;
      })
      .catch(e => this.log.exceptionS(e));
  }
}

export interface LineProcessor {
  begin?(line: string): void | Promise<void>;

  end?(): void | Promise<void>;

  /**
   * @returns `LineProcessor` the control is passed to the new processor
   *            - `begin` will be called with current line
   *            - `online` will be called with the following lines
   *          `void` the line was processed, continue processing
   *          `true` the line was processed and the processor should be retired
   *          `false` the line wasn't processed and the processor should be retired
   *                  the next-on-stack processor should be called with the same line
   */
  online(line: string): void | boolean | LineProcessor | Promise<void | boolean | LineProcessor>;
}

export interface RootLineProcessor extends LineProcessor {
  end?(): void;

  online(line: string): void | LineProcessor | Promise<void | LineProcessor>;
}

export class NoOpLineProcessor implements LineProcessor {
  constructor() {}

  online(_line: string): void {}
}

export class LambdaLineProcessor implements LineProcessor {
  constructor(private readonly _processor: (line: string) => void) {}

  online(line: string): void {
    this._processor(line);
  }
}

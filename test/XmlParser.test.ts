import * as assert from 'assert';

import { XmlParser, XmlTag, XmlTagProcessor } from '../src/util/XmlParser';
import { logger } from './LogOutputContent.test';

///

class Recorder implements XmlTagProcessor {
  constructor(
    readonly name: string,
    private readonly events: string[],
  ) {}

  onopentag(tag: XmlTag): XmlTagProcessor | void {
    if (tag.name === 'TestCase' || tag.name === 'Section') return new Recorder(tag.name, this.events);
  }

  end(): void {
    this.events.push(`end ${this.name}`);
    if (this.name === 'TestCase' && this.events.filter(e => e === 'end TestCase').length === 1)
      throw Error('the first test case fails');
  }

  ontext(dataTrimmed: string): void {
    if (dataTrimmed === 'throw') throw Error('ontext fails');
    this.events.push(`text ${dataTrimmed}`);
  }
}

const parse = async (xml: string): Promise<{ events: string[]; stack: string[] }> => {
  const events: string[] = [];
  const parser = new XmlParser(logger, new Recorder('root', events), (e: Error) => assert.fail(e));
  parser.write(xml);
  await parser.end();
  return { events, stack: parser.parserStack.map(p => (p as Recorder).name) };
};

describe('XmlParser', function () {
  it('finishes every processor of a complete document', async function () {
    const { events, stack } = await parse('<Run><TestCase><Section></Section></TestCase></Run>');

    assert.deepStrictEqual(events, ['end Section', 'end TestCase', 'end root']);
    assert.deepStrictEqual(stack, ['root']);
  });

  it('leaves the processors unfinished when the output ends inside them', async function () {
    const { events, stack } = await parse('<Run><TestCase><Section><Expression>');

    assert.deepStrictEqual(events, []);
    assert.deepStrictEqual(stack, ['root', 'TestCase', 'Section']);
  });

  it('continues after a processor has thrown', async function () {
    const { events, stack } = await parse(
      '<Run><TestCase>throw</TestCase><TestCase><Section>x</Section></TestCase></Run>',
    );

    assert.deepStrictEqual(events, ['end TestCase', 'text x', 'end Section', 'end TestCase', 'end root']);
    assert.deepStrictEqual(stack, ['root']);
  });

  it('keeps the innermost processor in the stack', async function () {
    const { events, stack } = await parse('<Run><TestCase><Section></Section>');

    assert.deepStrictEqual(events, ['end Section']);
    assert.deepStrictEqual(stack, ['root', 'TestCase']);
  });
});

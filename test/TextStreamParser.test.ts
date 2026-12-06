import * as assert from 'assert';

import { LambdaLineProcessor, TextStreamParser } from '../src/util/TextStreamParser';
import { logger } from './LogOutputContent.test';

///

const parse = async (...chunks: string[]): Promise<string[]> => {
  const lines: string[] = [];
  const parser = new TextStreamParser(logger, new LambdaLineProcessor(l => lines.push(l)));
  for (const c of chunks) parser.write(c);
  await parser.end();
  return lines;
};

describe('TextStreamParser', function () {
  it('splits lines with LF and CRLF', async function () {
    assert.deepStrictEqual(await parse('a\nb\r\nc'), ['a', 'b', 'c']);
  });

  it('joins a line which is split between chunks', async function () {
    assert.deepStrictEqual(await parse('ab', 'c\nd', 'e\n'), ['abc', 'de']);
  });

  it('handles a CRLF which is split between chunks', async function () {
    assert.deepStrictEqual(await parse('a\r', '\nb\r', '\n', 'c'), ['a', 'b', 'c']);
  });

  it('handles a huge write', async function () {
    const lines = await parse(Array.from({ length: 300000 }, (_, i) => `line ${i}`).join('\n'));
    assert.strictEqual(lines.length, 300000);
    assert.strictEqual(lines[299999], 'line 299999');
  });

  it('keeps empty lines', async function () {
    assert.deepStrictEqual(await parse('a\r\n\r', '\n\nb'), ['a', '', '', 'b']);
  });
});

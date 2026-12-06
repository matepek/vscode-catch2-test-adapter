import * as assert from 'assert';
import { PassThrough } from 'stream';

import { pipeOutputStreams2String } from '../src/util/ParserInterface';

///

describe('ParserInterface', function () {
  it('decodes a multibyte character which is split between chunks', async function () {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const result = pipeOutputStreams2String(stdout, stderr);

    const bytes = Buffer.from('árvíztűrő tükörfúrógép');
    for (let i = 0; i < bytes.length; ++i) stdout.write(bytes.subarray(i, i + 1)); // one byte per chunk
    stdout.end();
    stderr.end(Buffer.from('ü'));

    assert.deepStrictEqual(await result, ['árvíztűrő tükörfúrógép', 'ü']);
  });
});

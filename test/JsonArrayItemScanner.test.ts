import * as assert from 'assert';

import { JsonArrayItemScanner } from '../src/util/JsonArrayItemScanner';

///

const json = `{
  "context": {
    "date": "2026-12-07",
    "caches": [{ "type": "Data", "level": 1 }]
  },
  "benchmarks": [
    { "name": "BM_a/8", "values": [1, 2, {"x": "}]"}], "label": "\\"quoted {\\" [" },
    {
      "name": "BM_b",
      "error_occurred": true,
      "error_message": "a \\\\ backslash"
    }
  ]
}
`;

const expected = [
  { name: 'BM_a/8', values: [1, 2, { x: '}]' }], label: '"quoted {" [' },
  { name: 'BM_b', error_occurred: true, error_message: 'a \\ backslash' },
];

const scan = (...chunks: string[]): unknown[] => {
  const scanner = new JsonArrayItemScanner('benchmarks');
  return chunks.flatMap(c => scanner.write(c)).map(i => JSON.parse(i));
};

describe('JsonArrayItemScanner', function () {
  it('finds the items of the array in one chunk', function () {
    assert.deepStrictEqual(scan(json), expected);
  });

  it('finds the items when the text is split anywhere', function () {
    for (let i = 0; i <= json.length; ++i) {
      assert.deepStrictEqual(scan(json.substring(0, i), json.substring(i)), expected, `split at ${i}`);
    }
  });

  it('finds the items when every character is a chunk', function () {
    assert.deepStrictEqual(scan(...json.split('')), expected);
  });

  it('returns the items as soon as they are complete', function () {
    const scanner = new JsonArrayItemScanner('benchmarks');
    assert.deepStrictEqual(scanner.write('{"benchmarks": [{"name": "a"}, {"name"'), ['{"name": "a"}']);
    assert.deepStrictEqual(scanner.write(': "b"}'), ['{"name": "b"}']);
    assert.deepStrictEqual(scanner.write(']} {"name": "c"}'), []);
  });
});

import * as assert from 'assert';

import { reindentLines } from '../src/TestResultBuilder';

///

describe('TestResultBuilder', function () {
  describe('reindentLines', function () {
    it('removes the common indentation', function () {
      assert.deepStrictEqual(reindentLines(['    a', '      b', '    c  ']), ['a', '  b', 'c']);
    });

    it('ignores the blank lines', function () {
      assert.deepStrictEqual(reindentLines(['    a', '', '   ', '      b']), ['a', '', '', '  b']);
    });

    it('keeps lines without indentation', function () {
      assert.deepStrictEqual(reindentLines(['a', '  b']), ['a', '  b']);
    });
  });
});

import * as assert from 'assert';
import * as path from 'path';

import { errorToString, escapeRegExp, toWorkspaceRelative } from '../src/Util';

///

describe('Util', function () {
  describe('escapeRegExp', function () {
    it('matches the string literally', function () {
      for (const s of ['a.b', 'BM_x/8', 'f(int)*', 'x+y?', '[a]{2}', 'a|b', '^c$', 'back\\slash', 'BM_T<int>/1']) {
        assert.ok(new RegExp('^' + escapeRegExp(s) + '$').test(s), s);
      }
    });

    it('does not escape the characters which are not special', function () {
      // in POSIX regex `\<` and `\>` are word boundaries
      assert.strictEqual(escapeRegExp('BM_T<int>/min_time:0.5'), 'BM_T<int>/min_time:0\\.5');
    });
  });

  describe('errorToString', function () {
    it('includes the causes', function () {
      const e = Error('One of the tasks has failed.', { cause: Error('Task "build" has returned with 2') });
      assert.strictEqual(
        errorToString(e),
        'Error: One of the tasks has failed.\nCaused by: Error: Task "build" has returned with 2',
      );
      assert.strictEqual(errorToString('plain'), 'plain');
    });
  });

  describe('toWorkspaceRelative', function () {
    it('makes the paths inside of the workspace relative', function () {
      const ws = path.resolve('/w/proj');
      assert.strictEqual(toWorkspaceRelative(ws, path.join(ws, 'src', 'a.cpp')), path.join('src', 'a.cpp'));
      assert.strictEqual(toWorkspaceRelative(ws, path.resolve('/w/projX/a.cpp')), path.resolve('/w/projX/a.cpp'));
      assert.strictEqual(toWorkspaceRelative(ws, path.resolve('/other/a.cpp')), path.resolve('/other/a.cpp'));
      assert.strictEqual(toWorkspaceRelative(ws, ws), ws);
    });
  });
});

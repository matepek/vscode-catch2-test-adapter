import * as assert from 'assert';

import { forEachConcurrently } from '../src/coverage/common';

///

describe('coverage/common', function () {
  describe('forEachConcurrently', function () {
    it('processes every item with at most `limit` at the same time', async function () {
      const items = Array.from({ length: 20 }, (_, i) => i);
      const done: number[] = [];
      let running = 0;
      let maxRunning = 0;

      await forEachConcurrently(items, 3, async i => {
        maxRunning = Math.max(maxRunning, ++running);
        await new Promise(r => setTimeout(r, (i * 7) % 5));
        done.push(i);
        --running;
      });

      assert.deepStrictEqual(
        done.sort((a, b) => a - b),
        items,
      );
      assert.strictEqual(maxRunning, 3);
    });

    it('handles no items', async function () {
      await forEachConcurrently([], 3, async () => assert.fail());
    });
  });
});

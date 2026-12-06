import * as assert from 'assert';

import { ExecutableRunResult, ExecutableRunResultValue } from '../src/RunningExecutable';

///

describe('ExecutableRunResult', function () {
  it('is OK and shows the real exit code', function () {
    const r = ExecutableRunResult.create(3, null, false, false);
    assert.strictEqual(r.value, ExecutableRunResultValue.OK);
    assert.strictEqual(r.exitCode, 3);
    assert.strictEqual(r.toString(), 'Exit(3)');
    assert.strictEqual(ExecutableRunResult.create(0, null, false, false).toString(), 'Exit(0)');
  });

  it('is errored if the process could not be started', function () {
    const r = ExecutableRunResult.create(-2, null, false, false, new Error('spawn /x/test ENOENT'));
    assert.strictEqual(r.value, ExecutableRunResultValue.Errored);
    assert.strictEqual(r.toString(), 'Failed to start: spawn /x/test ENOENT');
  });

  it('is errored on a negative exit code', function () {
    const r = ExecutableRunResult.createFromErrorCode(-2, 'linux');
    assert.strictEqual(r.value, ExecutableRunResultValue.Errored);
    assert.strictEqual(r.toString(), 'Exit(-2): The process has terminated abnormally.');
  });

  it('explains the known windows crash codes, signed or unsigned', function () {
    for (const code of [-1073741819, 3221225477]) {
      const r = ExecutableRunResult.createFromErrorCode(code, 'win32');
      assert.strictEqual(r.value, ExecutableRunResultValue.Errored);
      assert.ok(r.toString().startsWith(`Exit(${code}): Access violation.`), r.toString());
    }
    const unknown = ExecutableRunResult.createFromErrorCode(0xc0000409 + 1, 'win32');
    assert.strictEqual(unknown.value, ExecutableRunResultValue.Errored);
    assert.strictEqual(ExecutableRunResult.createFromErrorCode(0xc0000409 + 1, 'linux').Ok, true);
  });

  it('prefers cancellation and timeout over the exit code', function () {
    assert.strictEqual(ExecutableRunResult.create(null, 'SIGTERM', true, true).toString(), 'Cancelled by user');
    assert.strictEqual(ExecutableRunResult.create(null, 'SIGTERM', false, true).toString(), 'Timed out');
    assert.strictEqual(
      ExecutableRunResult.create(null, 'SIGSEGV', false, false).toString(),
      'Signal received: SIGSEGV',
    );
  });
});

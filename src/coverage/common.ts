import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as ansi from 'ansi-colors';
import { Log } from 'vscode-test-adapter-util';
import * as TMA from '../TestMateApi';
import { SharedTestTags } from '../framework/SharedTestTags';

export const testMateExtensionId = 'matepek.vscode-catch2-test-adapter';

export const execute = async (
  cmd: string,
  args: string[],
  cwd: string | undefined,
  token: vscode.CancellationToken,
): Promise<[string, string]> => {
  const proc = cp.spawn(cmd, args, { stdio: 'pipe', cwd });
  const stdout: string[] = [];
  const stderr: string[] = [];

  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (o: string) => stdout.push(o));
  proc.stderr.on('data', (o: string) => stderr.push(o));

  let cancelSubscription: vscode.Disposable | undefined;
  const closeP = new Promise<void>((res, rej) => {
    proc.on('close', (code: number) => {
      if (code === 0) res();
      else rej(new Error(`Command '${cmd} ${args}' (${cwd}) failed with exit code: ${code}; ${stderr.join('')}`));
    });
    proc.on('error', err => rej(err));

    cancelSubscription = token.onCancellationRequested(() => {
      proc.kill();
      rej(new Error('Cancelled by user'));
    });
  });

  try {
    await closeP;
  } finally {
    cancelSubscription?.dispose();
  }
  return [stdout.join(''), stderr.join('')];
};

export const executeWithPlatformToolchain = async (
  cmd: string,
  args: string[],
  cwd: string | undefined,
  token: vscode.CancellationToken,
): Promise<[string, string]> => {
  if (process.platform === 'darwin') {
    return await execute('xcrun', [cmd, ...args], cwd, token);
  } else if (process.platform === 'linux' || process.platform === 'win32') {
    return await execute(cmd, args, cwd, token);
  } else {
    throw Error('assert platform toolchain');
  }
};

/**
 * advanced example
 */
export const create_advanced_activate =
  <TestMateAdapterT extends TMA.TestMateTestRunProfileAdapter>(
    configSection: string,
    label: string,
    factory: (log: Log) => TestMateAdapterT,
  ) =>
  async (context: vscode.ExtensionContext) => {
    const log = new Log(configSection, undefined, label, { depth: 3 }, false);
    context.subscriptions.push(log);
    const testMateExtension = vscode.extensions.getExtension<TMA.TestMateAPI>(testMateExtensionId);
    if (testMateExtension) {
      let adapter: TestMateAdapterT | null = null;
      let profile: TMA.TestMateTestRunProfile | null = null;

      const dispose = () => {
        if (profile) {
          profile.dispose();
          profile = null;
        }
        if (adapter) {
          log.info('disposed profile', adapter.label, adapter.kind, testMateExtensionId);
          adapter.dispose();
          adapter = null;
        }
      };
      context.subscriptions.push({ dispose });

      const create = async () => {
        if (!adapter) {
          const testMate = await testMateExtension.activate();
          adapter = factory(log);
          profile = testMate.createTestRunProfile(adapter);
          log.info('created profile', adapter?.label, adapter?.kind, testMateExtensionId);
        }
        if (profile) {
          const tag = cfg.get<string>('tag');
          profile.tag = typeof tag === 'string' ? new vscode.TestTag(tag) : SharedTestTags.runnable;
        }
      };

      const applyCfg = async (cfg: vscode.WorkspaceConfiguration) => {
        if (cfg.get('enabled', false)) await create();
        else dispose();
      };

      const getFirstEnabledWorkspaceConfig = () => {
        if (vscode.workspace.workspaceFolders) {
          for (const workspaceFolder of vscode.workspace.workspaceFolders) {
            const cfg = vscode.workspace.getConfiguration(configSection, workspaceFolder);
            if (cfg.get('enabled', false)) {
              return cfg;
            }
          }
        }
        return vscode.workspace.getConfiguration(configSection);
      };

      vscode.workspace.onDidChangeConfiguration(async event => {
        if (event.affectsConfiguration(configSection)) {
          const cfg = getFirstEnabledWorkspaceConfig();
          await applyCfg(cfg);
        }
      });

      const cfg = getFirstEnabledWorkspaceConfig();
      await applyCfg(cfg);
    } else {
      log.info('missing extension', testMateExtensionId);
    }
  };

/**
 * Indicates a test has errored. You should pass one or more
 * {@link vscode.TestMessage TestMessages} to describe the failure. This differs
 * from the "failed" state in that it indicates a test that couldn't be
 * executed at all, from a compilation error for example.
 * @param tests Test items to update.
 * @param message Messages associated with the test failure.
 */
export const markAsErrored = (
  testRun: TMA.TestMateTestRun,
  tests: ReadonlyArray<vscode.TestItem>[],
  message: vscode.TestMessage | readonly vscode.TestMessage[],
) => {
  for (const a of tests) for (const item of a) testRun.errored(item, message);
};

export const markAsErroredFromError = (
  testRun: TMA.TestMateTestRun,
  tests: ReadonlyArray<vscode.TestItem>[],
  message: string,
  log: Log,
  ...args: unknown[]
) => {
  log.error(message, ...args);
  markAsErrored(testRun, tests, new vscode.TestMessage(message + ' (See logs)'));
};

/** a problem which doesn't stop the coverage collection: it is logged and shown in the test run's output */
export function warnUser(testRun: TMA.TestMateTestRun, log: Log, message: string, details: string): void {
  log.warn(message, details);
  testRun.appendOutput(ansi.yellow(`Warning: ${message} Coverage may be partial.`) + '\r\n');
  if (details) testRun.appendOutput(details.replace(/\r?\n/g, '\r\n') + '\r\n');
}

/** runs `fn` for the items with at most `limit` of them at the same time, in the order of the items */
export async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

import * as vscode from 'vscode';
import { AbstractExecutable, TestsToRun } from './framework/AbstractExecutable';
import { Logger } from './Logger';
import { WorkspaceManager } from './WorkspaceManager';
import { SharedTestTags } from './framework/SharedTestTags';
import { TestItemManager } from './TestItemManager';
import * as TMA from './TestMateApi';
import * as llvm_cov from './coverage/llvm-cov';
import * as gcov from './coverage/gcov';
import * as custom from './coverage/custom';
import { noLimitTaskPoolMap, TaskPoolMap } from './util/TaskPool';

///

export async function activate(context: vscode.ExtensionContext): Promise<TMA.TestMateAPI> {
  const log = new Logger();
  context.subscriptions.push(log);

  log.info('Activating extension', context.extension.id);
  const controller = vscode.tests.createTestController('testmatecpp', 'TestMate C++');
  const workspace2manager = new Map<vscode.WorkspaceFolder, WorkspaceManager>();
  const testItemManager = new TestItemManager(controller);
  const executableChangedEmitter = new vscode.EventEmitter<Iterable<AbstractExecutable>>();
  const executableChanged = (e: Iterable<AbstractExecutable>): void => {
    executableChangedEmitter.fire(e);
  };

  ///

  const addWorkspaceManager = (wf: vscode.WorkspaceFolder): void => {
    if (workspace2manager.get(wf)) log.errorS('Unexpected workspace manager', wf);
    else workspace2manager.set(wf, new WorkspaceManager(wf, log, testItemManager, executableChanged));
  };

  const removeWorkspaceManager = (wf: vscode.WorkspaceFolder): void => {
    const manager = workspace2manager.get(wf);
    if (manager) {
      workspace2manager.delete(wf);
      manager.dispose();
    } else {
      log.errorS('Missing manager for workspace', wf);
    }
  };

  const addOpenedWorkspaces = () => {
    if (vscode.workspace.workspaceFolders) {
      for (const workspaceFolder of vscode.workspace.workspaceFolders) {
        addWorkspaceManager(workspaceFolder);
      }
    }
  };

  const initWorkspaceManagers = (forceReload: boolean) =>
    Promise.allSettled([...workspace2manager.values()].map(manager => manager.init(forceReload))).then<void>();

  const commandReloadWorkspaces = () => {
    for (const ws of workspace2manager.keys()) {
      removeWorkspaceManager(ws);
    }

    // just to make sure
    controller.items.replace([]);

    addOpenedWorkspaces();

    return initWorkspaceManagers(false);
  };

  ///

  controller.resolveHandler = (item: vscode.TestItem | undefined): Thenable<void> => {
    if (item) {
      const testData = testItemManager.mapToTest(item);
      if (testData) {
        //testData.resolve();
        return Promise.resolve();
      } else {
        log.errorS('Missing TestData for item', item.id, item.label);
        return Promise.resolve();
      }
    } else {
      return initWorkspaceManagers(false);
    }
  };

  ///

  controller.refreshHandler = (_token: vscode.CancellationToken): Thenable<void> => {
    return commandReloadWorkspaces();
  };

  ///

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(event => {
      for (const workspaceFolder of event.removed) {
        removeWorkspaceManager(workspaceFolder);
      }

      for (const workspaceFolder of event.added) {
        addWorkspaceManager(workspaceFolder);
      }
    }),
  );

  const collectExecutablesForRun = (
    include: readonly vscode.TestItem[] | undefined,
    exclude: readonly vscode.TestItem[] | undefined,
    testTag: vscode.TestTag | undefined,
  ) => {
    const managersToRun = new Map<WorkspaceManager, Map<AbstractExecutable, TestsToRun>>();
    const getTestsToRun = (executable: AbstractExecutable) => {
      const manager = workspace2manager.get(executable.shared.workspaceFolder)!;
      let executables = managersToRun.get(manager);
      if (!executables) {
        executables = new Map<AbstractExecutable, TestsToRun>();
        managersToRun.set(manager, executables);
      }
      let tests = executables.get(executable);
      if (!tests) {
        tests = new TestsToRun();
        executables.set(executable, tests);
      }
      return tests;
    };

    const excludeSet = new Set(exclude); // it is checked for every item of the tree
    const enumerator = (type: 'direct' | 'parent') => (item: vscode.TestItem) => {
      if (testTag && !item.tags.some(t => t.id === testTag.id)) return;
      if (excludeSet.has(item)) return;

      const [test, exec] = testItemManager.mapToTestOrExec(item);

      if (test) {
        const tests = getTestsToRun(test.exec);
        tests[type].push(test);
      } else if (exec?.shared.executableRunAsImplicitAll) {
        const tests = getTestsToRun(exec);
        tests.implicitAll = true;
      } else if (item.children.size) {
        item.children.forEach(enumerator('parent'));
      }
    };

    if (include) include.forEach(enumerator('direct'));
    else controller.items.forEach(enumerator('parent'));

    return managersToRun;
  };

  let runCount = 0;
  let debugCount = 0;

  const oneTask_PoolForExecutables = new TaskPoolMap(1);

  const startTestRun = async (
    request: vscode.TestRunRequest,
    testTag: vscode.TestTag | undefined,
    profileAdapter: TMA.TestMateTestRunProfileAdapter | null,
  ) => {
    if (debugCount) {
      vscode.window.showWarningMessage('Cannot run new tests while debugging.');
      return;
    }

    const testRun = controller.createTestRun(request);
    ++runCount;

    try {
      const managers = collectExecutablesForRun(request.include, request.exclude, testTag);

      const runQueue: Thenable<void>[] = [];
      for (const [manager, executables] of managers) {
        const testRunHandler = profileAdapter?.createTestRunHandler(testRun, manager.workspaceFolder);
        const taskPoolForExecutables = (
          testRunHandler ? (testRunHandler?.allowExecutableConcurrentInvocations ?? false) : true
        )
          ? noLimitTaskPoolMap
          : oneTask_PoolForExecutables;
        runQueue.push(
          manager
            .run(executables, {
              testRun,
              taskPoolForExecutables,
              testRunHandler,
            })
            .catch(e => {
              vscode.window.showErrorMessage('Unexpected error from run: ' + e);
            }),
        );
      }
      await Promise.allSettled(runQueue);
    } catch (e) {
      log.errorS('runHandler errored', e);
    } finally {
      testRun.end();
      --runCount;
    }
  };

  const testResultInvalidator = executableChangedEmitter.event(executables => {
    const changedItems: vscode.TestItem[] = [];
    for (const e of executables) {
      const ei = e.getExecTestItem();
      if (ei) changedItems.push(ei);
      else for (const t of e.getTests()) changedItems.push(t.item);
    }
    controller.invalidateTestResults(changedItems);
  });

  const continousRunThese = new Map<vscode.TestRunRequest, TMA.TestMateTestRunProfileAdapter | null>();
  const continousRunHandler = executableChangedEmitter.event(executables => {
    if (continousRunThese.size === 0) return;
    const requests = new Map<
      vscode.TestRunProfile | undefined,
      { include: vscode.TestItem[]; exclude: vscode.TestItem[]; tmaProfile: TMA.TestMateTestRunProfileAdapter | null }
    >();
    for (const [trr, tmaProfile] of continousRunThese.entries()) {
      let req = requests.get(trr.profile);
      if (req === undefined) {
        req = {
          include: [],
          exclude: [],
          tmaProfile,
        };
        requests.set(trr.profile, req);
      }
      if (trr.include === undefined) {
        for (const exec of executables) {
          const execTestItem = exec.getExecTestItem();
          if (execTestItem) req.include.push(execTestItem);
          else {
            for (const test of exec.getTests()) {
              if (!test.skipped) req.include.push(test.item);
            }
          }
        }
      } else {
        const isRelevant = (item: vscode.TestItem, skipSkiped: boolean): boolean | null | undefined => {
          const atest = testItemManager.mapToTest(item);
          if (atest === undefined)
            if (testItemManager.isParent(item)) return null;
            else {
              // missing, can happen when removed and reloaded. vscode doesnt clear up continous run
              throw Error('missing continous item');
            }
          if (skipSkiped && atest.skipped) {
            return false;
          }
          for (const e of executables) {
            if (atest.exec === e) return true;
          }
          return false;
        };

        const recursiveCheckDescendants = (item: vscode.TestItem) => {
          for (const [_, childItem] of item.children) {
            const isRelevantChild = isRelevant(childItem, true);
            if (isRelevantChild) req!.include.push(childItem);
            else if (isRelevantChild === null) recursiveCheckDescendants(childItem);
          }
        };

        for (const itemOrig of trr.include) {
          let item: vscode.TestItem | undefined = itemOrig;
          if (!testItemManager.has(item)) {
            // missing, can happen when removed and reloaded. vscode doesnt clear up continous run items
            const path = [item.id];
            let c = item.parent;
            while (c) {
              path.unshift(c.id);
              c = c.parent;
            }
            item = testItemManager.findPath(path);
            if (item === undefined) {
              log.infoS('continous wan to run some non-existing tests, ignoring it', itemOrig.id);
              continue;
            }
          }
          const isItemRelevant = isRelevant(item, false);
          if (isItemRelevant === true) req.include.push(item);
          // in case of using grouping, has to go deeper
          else if (isItemRelevant === null) {
            recursiveCheckDescendants(item);
          }
        }
      }
      if (trr.exclude !== undefined) {
        req.exclude.push(...trr.exclude);
      }
    }
    for (const [profile, req] of requests) {
      if (req.include === undefined || req.include.length > 0) {
        startTestRun(new vscode.TestRunRequest(req.include, req.exclude, profile, true), profile?.tag, req.tmaProfile);
      }
    }
  });

  const runProfile = controller.createRunProfile(
    'Run Test',
    vscode.TestRunProfileKind.Run,
    async (request: vscode.TestRunRequest, cancellation: vscode.CancellationToken): Promise<void> => {
      if (request.continuous) {
        continousRunThese.set(request, null);
        cancellation.onCancellationRequested(() => continousRunThese.delete(request));
      } else {
        return startTestRun(request, SharedTestTags.runnable, null);
      }
    },
    true,
    SharedTestTags.runnable,
    true,
  );

  // https://github.com/matepek/vscode-catch2-test-adapter/issues/375
  let currentDebugExec = '';
  let currentDebugArgs: string[] = [];
  const setCurrentDebugVars = (exec: string, args: string[]) => {
    currentDebugExec = exec;
    currentDebugArgs = args;
  };

  const debugProfile = controller.createRunProfile(
    'Debug Test',
    vscode.TestRunProfileKind.Debug,
    async (request: vscode.TestRunRequest, _cancellation: vscode.CancellationToken): Promise<void> => {
      if (runCount) {
        vscode.window.showWarningMessage('Cannot debug test while running test(s).');
        return;
      }
      if (debugCount) {
        vscode.window.showWarningMessage('Cannot debug test while debugging.');
        return;
      }

      const testRun = controller.createTestRun(request);
      ++debugCount;

      try {
        const managers = collectExecutablesForRun(request.include, request.exclude, undefined);

        if (managers.size != 1) {
          vscode.window.showWarningMessage('You should only run 1 test case, no group.');
          return;
        }

        const runQueue: Thenable<void>[] = [];

        for (const [manager, executables] of managers) {
          if (executables.size != 1) {
            vscode.window.showWarningMessage('You should only run 1 test case, no group.');
            return;
          }

          const testsToRun = [...executables.values()][0];

          if (testsToRun.direct.length != 1) {
            // workaround for https://github.com/matepek/vscode-catch2-test-adapter/issues/464
            if (new Set(testsToRun.direct.map(x => x.id)).size != 1) {
              vscode.window.showWarningMessage('You should only run 1 test case, no group.');
              return;
            }
          }
          const test = testsToRun.direct[0];
          runQueue.push(
            manager
              .debug(test, testRun, setCurrentDebugVars)
              .catch(e => {
                vscode.window.showErrorMessage('Unexpected error from debug: ' + e);
              })
              .finally(() => setCurrentDebugVars('', [])),
          );
        }

        await Promise.allSettled(runQueue);
      } catch (e) {
        log.errorS('debugHandler errored. never should be here', e);
      } finally {
        testRun.end();
        --debugCount;
      }
    },
    false,
    SharedTestTags.debuggable,
  );

  context.subscriptions.push({
    dispose(): void {
      log.info('Deactivating extension');
      for (const wf of workspace2manager.keys()) {
        removeWorkspaceManager(wf);
      }
      log.info('Disposing controller');
      testResultInvalidator.dispose();
      continousRunHandler.dispose();
      runProfile.dispose();
      debugProfile.dispose();
      controller.dispose();
      log.info('Deactivating finished');
      log.dispose();
    },
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('testMate.cmd.reload-tests', () => initWorkspaceManagers(true)),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('testMate.cmd.reload-workspaces', commandReloadWorkspaces),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'testMate.test.copyToClipboardExecutionPrompt',
      async (...items: vscode.TestItem[]) => {
        const managers = collectExecutablesForRun(items, undefined, undefined);
        const prompts: string[] = [];
        for (const [manager, executables] of managers) {
          prompts.push(...(await manager.generateExecutionPrompts(executables)));
        }
        try {
          await vscode.env.clipboard.writeText(prompts.join(';\n'));
          vscode.window.showInformationMessage('Text successfully copied to clipboard.');
        } catch (error) {
          vscode.window.showErrorMessage(`Clipboard write operation failed: ${error}`);
        }
      },
    ),
  );

  context.subscriptions.push(vscode.commands.registerCommand('testMate.cmd.get-debug-exec', () => currentDebugExec));

  context.subscriptions.push(
    vscode.commands.registerCommand('testMate.cmd.get-debug-args', () =>
      currentDebugArgs.map(a => a.replaceAll('"', '\\"')).join('" "'),
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('testMate.cmd.get-debug-arguments', () =>
      currentDebugArgs.map(a => a.replaceAll('"', '\\"')).map(a => `"${a}"`),
    ),
  );

  addOpenedWorkspaces();

  log.info('Activation finished');

  [...workspace2manager.values()].forEach(manager => manager.initAtStartupIfRequestes());

  const cfgCoverageProfile = 'testMate.cpp.coverage.profile';
  const cfgCoverageProfileDefaultSection = 'default';
  const getCfgCoverageProfileSectionDefault = () =>
    vscode.workspace.getConfiguration(cfgCoverageProfile).get<string>(cfgCoverageProfileDefaultSection);
  let defaultProfile = getCfgCoverageProfileSectionDefault();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(`${cfgCoverageProfile}.${cfgCoverageProfileDefaultSection}`)) {
        defaultProfile = getCfgCoverageProfileSectionDefault();
      }
    }),
  );

  const createTestRunProfile = (adapter: TMA.TestMateTestRunProfileAdapter) => {
    log.info('TestRunProfile: creating', adapter.label, adapter.kind);
    const profile = controller.createRunProfile(
      adapter.label,
      adapter.kind,
      async (request: vscode.TestRunRequest, cancellation: vscode.CancellationToken): Promise<void> => {
        log.debug('Using RunProfile', adapter.label, adapter.kind);
        if (request.continuous) {
          continousRunThese.set(request, adapter);
          cancellation.onCancellationRequested(() => continousRunThese.delete(request));
        } else {
          return startTestRun(request, profile.tag ?? SharedTestTags.runnable, adapter);
        }
      },
      adapter.kind === vscode.TestRunProfileKind.Coverage && adapter.label === defaultProfile,
      adapter.tag ?? SharedTestTags.runnable, // works with undefined, runs all but maybe better like this
      true,
    );

    profile.configureHandler = adapter.configureHandler;
    profile.loadDetailedCoverage = adapter.loadDetailedCoverage;

    return profile;
  };

  llvm_cov.advanced_activate(context);
  gcov.advanced_activate(context);
  custom.advanced_activate(context);

  return {
    createTestRunProfile,
  };
}

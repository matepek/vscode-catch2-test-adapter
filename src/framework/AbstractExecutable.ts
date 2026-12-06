import path, * as pathlib from 'path';
import * as vscode from 'vscode';
import * as fs from 'fs';
import { EOL } from 'os';

import { SharedVarOfExec } from './SharedVarOfExec';
import { AbstractTest } from './AbstractTest';
import { combine, TaskPool } from '../util/TaskPool';
import { ExecutableRunResultValue, RunningExecutable } from '../RunningExecutable';
import { promisify } from 'util';
import {
  Version,
  getAbsolutePath,
  CancellationToken,
  reindentStr,
  getModiTime,
  applyRegexpWithSubstitution,
} from '../Util';
import {
  createRegexReplaceForStringVariable,
  createPythonIndexerForPathVariable,
  resolveAllAsync,
  ResolveRuleAsync,
  resolveVariablesAsync,
} from '../util/ResolveRule';
import {
  TestGroupingConfig,
  GroupByExecutable,
  GroupByTagRegex,
  GroupByRegex,
  testGroupingForEach,
  GroupBySource,
  GroupByTags,
  GroupByLabel,
  GroupBySplittedTestName,
} from '../TestGroupingInterface';
import { ChildProcessWithoutNullStreams, isSpawnBusyError } from '../util/FSWrapper';
import { TestResultBuilder } from '../TestResultBuilder';
import { debugBreak } from '../util/DevelopmentHelper';
import { SpawnBuilder } from '../Spawner';
import { SharedTestTags } from './SharedTestTags';
import { Disposable, errorToString } from '../Util';
import { FilePathResolver, TestItemParent } from '../TestItemManager';
import { Logger } from '../Logger';
import { TestRunData } from '../TestRunData';
import * as TMA from '../TestMateApi';

///

export abstract class AbstractExecutable<TestT extends AbstractTest = AbstractTest>
  implements Disposable, FilePathResolver
{
  constructor(
    readonly shared: SharedVarOfExec,
    readonly frameworkName: string,
    readonly frameworkVersion: Version | undefined,
  ) {
    this._execItem = new ExecutableGroup(this);
    const versionStr = frameworkVersion ? frameworkVersion.toString() : 'unknown';

    const tags: Record<string, string> = {};
    tags[this.frameworkName] = `${this.frameworkName}@${versionStr}`;
    shared.log.setTags(tags);

    AbstractExecutable._reportedFrameworks.push(frameworkName);
    this.log = this.shared.log;
  }

  readonly log: Logger;

  dispose(): void {
    for (const test of this._tests.values()) {
      this.removeTest(test);
    }
    // the root level item which shows the error of an executable without tests
    this._execItem.clearError();
  }

  private static _reportedFrameworks: string[] = [];

  protected _getGroupByExecutable(): GroupByExecutable {
    return {
      label: this.shared.name,
      description: this.shared.description,
    };
  }

  private _lastReloadTime: number | undefined = undefined;

  // don't use this directly because _addTest and _getTest can be overwritten
  private _tests = new Map<string /*id*/, AbstractTest>();

  protected _addTest(testId: string, test: AbstractTest): void {
    this._tests.set(testId, test);
  }

  protected _getTest(testId: string): TestT | undefined {
    return this._tests.get(testId) as TestT;
  }

  public getTests(): Iterable<AbstractTest> {
    return this._tests.values();
  }

  public hasTestItem(item: vscode.TestItem): boolean {
    if (this._execItem.getItem()?.id === item.id) return true;
    const found = this._tests.get(item.id);
    if (found?.item.id === item.id) return true;
    for (const test of this._tests.values()) {
      const found = test.hasSubTestItem(item);
      if (found) return true;
    }
    return false;
  }

  private async _getOrCreateChildGroup(
    idIn: string | undefined,
    label: string,
    description: string,
    itemOfLevel: vscode.TestItem | undefined,
    resolvedFile: string | undefined, // sets file only if not exists. can be misleading but we don't know better
    line: undefined | string | number,
  ): Promise<vscode.TestItem> {
    const childrenOfLevel = this.shared.testController.getChildCollection(itemOfLevel);
    const id = idIn ?? label;
    const found = childrenOfLevel.get(id);
    if (found) {
      return found;
    } else {
      const testItem = await this.shared.testController.createOrReplace(
        itemOfLevel,
        id,
        label,
        resolvedFile,
        line,
        undefined,
      );
      testItem.description = description;
      testItem.tags = [SharedTestTags.runnable, ...this.shared.testTags];
      return testItem;
    }
  }

  private async _resolveAndGetOrCreateChildGroup(
    itemOfLevel: vscode.TestItem | undefined,
    id: string | undefined,
    label: string,
    description: string | undefined,
    varsToResolve: ResolveRuleAsync<string>[],
    resolvedFile?: string | undefined,
    line?: undefined | string | number,
  ): Promise<vscode.TestItem> {
    const resolvedId = id !== undefined ? await this.resolveTextEx(id, varsToResolve) : undefined;
    const resolvedLabel = await this.resolveTextEx(label, varsToResolve);
    const resolvedDescr = description !== undefined ? await this.resolveTextEx(description, varsToResolve) : '';

    return this._getOrCreateChildGroup(resolvedId, resolvedLabel, resolvedDescr, itemOfLevel, resolvedFile, line);
  }

  private _updateVarsWithTags(tg: TestGroupingConfig, tags: string[], tagsResolveRule: ResolveRuleAsync<string>): void {
    const tagVar = '${tag}';

    tagsResolveRule.rule = async (): Promise<string> => {
      let tagFormat = `${tagVar}`;
      if (tg.tagFormat !== undefined) {
        if (tg.tagFormat.indexOf(tagVar) === -1) {
          this.shared.log.warn(`tagFormat should contain "${tagVar}" substring`, tg.tagFormat);
        } else {
          tagFormat = tg.tagFormat;
        }
      }
      return tags.map(t => tagFormat.replace(tagVar, t)).join('');
    };
  }

  private static readonly _variableRe = /\$\{[^ ]*\}/;

  async resolveText(text: string): Promise<string> {
    let resolvedText = text;
    try {
      resolvedText = await resolveAllAsync(resolvedText, this.shared.varToValue, false);

      if (resolvedText.match(AbstractExecutable._variableRe))
        this.shared.log.warn('Possibly unresolved variable', resolvedText, text, this);
    } catch (e) {
      this.shared.log.error('resolveText', text, e, this);
    }
    return resolvedText;
  }

  async resolveTextEx(text: string, additionalVarToValue: readonly ResolveRuleAsync[]): Promise<string> {
    let resolvedText = text;
    try {
      const varToValue = [...this.shared.varToValue, ...additionalVarToValue];
      resolvedText = await resolveAllAsync(resolvedText, varToValue, false);

      if (resolvedText.match(AbstractExecutable._variableRe))
        this.shared.log.warn('Possibly unresolved variable', resolvedText, text, this);
    } catch (e) {
      this.shared.log.error('resolveText', text, e, this);
    }
    return resolvedText;
  }

  private static readonly _tagVar = '${tags}';

  /**
   * If there is a special group called 'groupByExecutable' then we will store
   * the corresponding TestItem for error reporting and other features.
   * It can be nested, in this case the shallowest/first will be stored.
   */
  private readonly _execItem: ExecutableGroup;

  public getExecTestItem(): vscode.TestItem | undefined {
    return this._execItem.getItem();
  }

  protected async _createTreeAndAddTest(
    testGrouping: TestGroupingConfig,
    testId: string,
    resolvedFile: string | undefined,
    _lineInFile: string | undefined, // currently we don't use it for subtree creation
    tags: string[], // in case of google test it is the TestCase
    _description: string | undefined, // currently we don't use it for subtree creation
    createTest: (parent: TestItemParent, testName: string | undefined) => TestT,
    updateTest: (test: TestT) => Promise<void> | void,
    itemId: string = testId, // the id of the TestItem if it differs from the name used for grouping
  ): Promise<TestT> {
    this.shared.log.info('testGrouping', { testId, resolvedFile, tags, testGrouping });

    tags.sort();

    const tagsResolveRule: ResolveRuleAsync<string> = {
      resolve: AbstractExecutable._tagVar,
      rule: '', // will be filled soon enough
    };
    const sourceRelPath = resolvedFile ? pathlib.relative(this.shared.workspaceFolder.uri.fsPath, resolvedFile) : '';

    const varsToResolve = [
      tagsResolveRule,
      createPythonIndexerForPathVariable('sourceAbsPath', resolvedFile ? resolvedFile : ''),
      createPythonIndexerForPathVariable('sourceRelPath', sourceRelPath),
      createRegexReplaceForStringVariable(this.log, 'sourceRelPath', sourceRelPath), // TODO: add to documentation, regex
      createRegexReplaceForStringVariable(this.log, 'testName', testId), // TODO: add to documentation, regex
    ];

    // undefined means root
    let itemOfLevel: vscode.TestItem | undefined = undefined;
    let testName: string | undefined = undefined;

    try {
      const groupByTagRegexOrRegex = async (
        groupType: 'groupByTagRegex' | 'groupByRegex',
        g: GroupByTagRegex | GroupByRegex,
      ): Promise<void> => {
        this._updateVarsWithTags(g, tags, tagsResolveRule);

        if (g.regexes) {
          if (Array.isArray(g.regexes) && g.regexes.length > 0 && g.regexes.every(v => typeof v === 'string')) {
            let match: RegExpMatchArray | null = null;

            const matchOn = groupType == 'groupByTagRegex' ? tags : [testId];

            let reIndex = 0;
            while (reIndex < g.regexes.length && match == null) {
              let tagIndex = 0;
              while (tagIndex < matchOn.length && match == null) {
                match = matchOn[tagIndex++].match(g.regexes[reIndex]);
              }
              reIndex++;
            }

            if (match !== null) {
              this.shared.log.info(groupType + ' matched on', testId, g.regexes[reIndex - 1]);
              const matchGroup = match[1] ? match[1] : match[0];

              const lowerMatchGroup = matchGroup.toLowerCase();

              const matchVar: ResolveRuleAsync[] = [
                { resolve: '${match}', rule: matchGroup },
                { resolve: '${match_lowercased}', rule: lowerMatchGroup },
                {
                  resolve: '${match_upperfirst}',
                  rule: async (): Promise<string> =>
                    lowerMatchGroup.substring(0, 1).toUpperCase() + lowerMatchGroup.substring(1),
                },
              ];

              const label = g.label ? await resolveVariablesAsync(g.label, matchVar) : matchGroup;
              const description =
                g.description !== undefined ? await resolveVariablesAsync(g.description, matchVar) : undefined;

              itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                itemOfLevel,
                undefined,
                label,
                description,
                varsToResolve,
                resolvedFile,
                undefined,
              );
            } else if (g.groupUngroupedTo) {
              itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                itemOfLevel,
                undefined,
                g.groupUngroupedTo,
                undefined,
                varsToResolve,
              );
            }
          } else {
            this.shared.log.warn(groupType + '.regexes should be a non-empty array of strings.', g.regexes);
          }
        } else {
          this.shared.log.warn(groupType + ' missing "regexes": skipping grouping level');
        }
      };

      await testGroupingForEach(testGrouping, {
        groupByLabel: async (g: GroupByLabel): Promise<void> => {
          if (g.testName) testName = g.testName;
          const label = g.label ?? '${filename}';
          const id = label;
          const description = g.description ?? '${relDirpath}${osPathSep}';
          itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
            itemOfLevel,
            id,
            label,
            description,
            varsToResolve,
            undefined,
            undefined,
          );
        },
        groupByExecutable: async (g: GroupByExecutable): Promise<void> => {
          this._updateVarsWithTags(g, tags, tagsResolveRule);

          const optionHash = this.shared.optionsHash;
          const id = (g.mergeByLabel === true ? '' : this.shared.path) + `#${optionHash}`;
          const label = g.label ?? '${filename}';
          const description = g.description ?? '${relDirpath}${osPathSep}';

          itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
            itemOfLevel,
            id,
            label,
            description,
            varsToResolve,
            undefined,
            undefined,
          );

          // special item handling for exec
          this._execItem.setItem(itemOfLevel);
        },
        groupBySource: async (g: GroupBySource): Promise<void> => {
          this._updateVarsWithTags(g, tags, tagsResolveRule);

          if (resolvedFile) {
            const id = resolvedFile;
            const label = g.label ?? '${sourceRelPath[-1]}';
            const description = g.description ?? '${sourceRelPath[0:-1]}';

            itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
              itemOfLevel,
              id,
              label,
              description,
              varsToResolve,
              resolvedFile,
              undefined,
            );
          } else if (g.groupUngroupedTo) {
            itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
              itemOfLevel,
              undefined,
              g.groupUngroupedTo,
              undefined,
              varsToResolve,
            );
          }
        },
        groupBySplittedTestName: async (g: GroupBySplittedTestName): Promise<void> => {
          let splitBy: string | RegExp = g.splitBy ?? '.';
          splitBy = splitBy.startsWith('`') ? new RegExp(splitBy.substring(1)) : splitBy;
          const parts = testId.split(splitBy);
          this.log.debug('groupBySplittedTestName', splitBy, parts);
          testName = parts.pop();
          if (testName === undefined) {
            throw Error(`assert, we always shou.ld have at least 1 part`);
          }
          for (const partAsLabel of parts) {
            itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
              itemOfLevel,
              undefined,
              partAsLabel,
              undefined,
              varsToResolve,
              undefined,
              undefined,
            );
          }
        },
        groupByTags: async (g: GroupByTags): Promise<void> => {
          this._updateVarsWithTags(g, tags, tagsResolveRule);

          if (
            g.tags === undefined ||
            (Array.isArray(g.tags) && g.tags.every(v => Array.isArray(v) && v.every(vv => typeof vv === 'string')))
          ) {
            if (g.tags === undefined || g.tags.length === 0 || g.tags.every(t => t.length == 0)) {
              if (tags.length > 0) {
                itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                  itemOfLevel,
                  undefined,
                  g.label ?? AbstractExecutable._tagVar,
                  g.description,
                  varsToResolve,
                  resolvedFile,
                  undefined,
                );
              } else if (g.groupUngroupedTo) {
                itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                  itemOfLevel,
                  undefined,
                  g.groupUngroupedTo,
                  undefined,
                  varsToResolve,
                );
              }
            } else {
              const combos = g.tags.filter(arr => arr.length > 0);
              const foundCombo = combos.find(combo => combo.every(t => tags.indexOf(t) !== -1));

              if (foundCombo) {
                this._updateVarsWithTags(g, foundCombo, tagsResolveRule);
                itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                  itemOfLevel,
                  undefined,
                  g.label ?? AbstractExecutable._tagVar,
                  g.description,
                  varsToResolve,
                  resolvedFile,
                  undefined,
                );
              } else if (g.groupUngroupedTo) {
                itemOfLevel = await this._resolveAndGetOrCreateChildGroup(
                  itemOfLevel,
                  undefined,
                  g.groupUngroupedTo,
                  undefined,
                  varsToResolve,
                );
              }
            }
          } else {
            this.shared.log.warn('groupByTags.tags should be an array of strings. Empty array is OK.', g.tags);
          }
        },
        groupByTagRegex: async (g: GroupByTagRegex): Promise<void> => groupByTagRegexOrRegex('groupByTagRegex', g),
        groupByRegex: async (g: GroupByRegex): Promise<void> => groupByTagRegexOrRegex('groupByRegex', g),
      });
    } catch (e) {
      this.shared.log.exceptionS(e);
    }

    const found = this.shared.testController.getChildCollection(itemOfLevel).get(itemId);

    if (found) {
      const test = this.shared.testController.mapToTest(found) as TestT;
      if (!test) throw Error('missing test for item');
      await updateTest(test);
      this._addTest(test.id, test);
      return test;
    } else {
      if (testName) {
        testName = await this.resolveTextEx(testName, varsToResolve);
      }
      const test = createTest(itemOfLevel, testName);
      this._addTest(test.id, test);
      return test;
    }
  }

  private rescursiveRemoveIfLeaf(testItem: vscode.TestItem | undefined): void {
    if (testItem === undefined) return;
    if (testItem.children.size > 0) return;

    this.shared.testController.removeFromParent(testItem);
    this.rescursiveRemoveIfLeaf(testItem.parent);
  }

  private removeTest(test: AbstractTest): void {
    const toProcess: vscode.TestItem[] = [test.item];
    while (toProcess.length > 0) {
      const curr = toProcess.pop()!;
      this.shared.testController.removeFromParent(curr);
      curr.children.forEach(c => toProcess.push(c));
    }

    this.rescursiveRemoveIfLeaf(test.item.parent);
  }

  protected async _createAndAddError(label: string, message: string): Promise<void> {
    await this._execItem.setError(label, message);
  }

  protected async _createAndAddUnexpectedStdError(stdout: string, stderr: string): Promise<void> {
    await this._createAndAddError(
      `⚡️ Unexpected ERROR while parsing`,
      [
        `❗️Unexpected stderr!`,
        `(One might can use ignoreTestEnumerationStdErr as the LAST RESORT. Check README for details.)`,
        `spawn`,
        `stout:`,
        `${stdout}`,
        `stderr:`,
        `${stderr}`,
      ].join(EOL),
    );
  }

  private _splitTestSetForMultirunIfEnabled(tests: readonly AbstractTest[]): (readonly AbstractTest[])[] {
    const parallelizationLimit = this.shared.parallelizationPool.maxTaskCount;

    if (parallelizationLimit > 1 || this.shared.maxTestsPerExecutable !== null) {
      // user intention?
      let testPerTask = Math.max(1, Math.round(tests.length / parallelizationLimit));

      if (this.shared.maxTestsPerExecutable !== null) {
        testPerTask = Math.min(testPerTask, this.shared.maxTestsPerExecutable);
      }

      const targetTaskCount = Math.min(tests.length, Math.max(1, Math.round(tests.length / testPerTask)));

      const buckets: AbstractTest[][] = Array.from({ length: targetTaskCount }, () => []);

      for (let i = 0; i < tests.length; ++i) {
        buckets[i % buckets.length].push(tests[i]);
      }

      if (buckets.length > 1) {
        this.shared.log.info(
          "Parallel execution of the same executable is enabled. Note: This can cause problems if the executable's test cases depend on the same resource.",
          buckets.length,
        );
      }

      return buckets;
    } else {
      return [tests];
    }
  }

  private _splitTestsToSmallEnoughSubsetsAndRemoveLooLongIds(
    tests: readonly AbstractTest[],
    testRun: vscode.TestRun,
  ): AbstractTest[][] {
    const subsets: AbstractTest[][] = [];
    let charCount = 0;

    for (const test of tests) {
      if (test.id.length > this.shared.testNameLengthLimit) {
        this.shared.log.warnS(
          'Test name/ID is longer than configured limit.',
          test.id,
          this.shared.testNameLengthLimit,
        );
        testRun.errored(
          test.item,
          new vscode.TestMessage(
            new vscode.MarkdownString(
              `Test name "\`${test.id}\`" exceeds lenght limit "\`${this.shared.testNameLengthLimit}\`".\n\nCheck "\`testMate.cpp.test.testNameLengthLimit\`" in settings for more information.`,
            ),
          ),
        );
      } else {
        if (subsets.length == 0 || charCount + test.id.length > this.shared.testNameLengthLimit) {
          subsets.push([]);
          charCount = 0;
        }
        subsets[subsets.length - 1].push(test);
        charCount += test.id.length;
      }
    }

    return subsets;
  }

  protected abstract _reloadChildren(cancellationToken: CancellationToken): Promise<void>;

  /** the same as the listing timeout of the frameworks which use `spawnAsync` */
  protected static readonly _listingTimeoutMs = 30000;

  /**
   * Waits for `work` which processes the output of a listing `process`, and kills the process if it hangs:
   * otherwise it would hold the reload lock and a slot of the task pool forever.
   */
  protected async _awaitListing<T>(process: ChildProcessWithoutNullStreams, work: Promise<T>): Promise<T> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.shared.log.warn('test listing has timed out, killing it', this.shared.path);
      process.kill();
      setTimeout(() => {
        if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL');
      }, 5000);
    }, AbstractExecutable._listingTimeoutMs);

    try {
      const result = await work;
      // the output is partial: it shouldn't be used as the test list
      if (timedOut) throw Error(`Test listing has timed out after ${AbstractExecutable._listingTimeoutMs / 1000}s`);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  protected abstract _getRunParamsInner(childrenToRun: readonly Readonly<AbstractTest>[] | null): string[];

  private async _getRunParams(childrenToRun: readonly Readonly<AbstractTest>[] | null): Promise<string[]> {
    const prependTestRunningArgs = await Promise.all(this.shared.prependTestRunningArgs.map(x => this.resolveText(x)));
    return prependTestRunningArgs.concat(this._getRunParamsInner(childrenToRun));
  }

  async generateExecutionPrompt(testsToRun: TestsToRun): Promise<string> {
    const tests = this._testsFromTestsToRun(testsToRun);
    const execParams = await this._getRunParams(tests);
    const execEnvs = this.shared.options.customEnv;
    const pathForExecution = await this._getPathForExecution();
    const wp = this.shared.workspacePath + '/';
    const pathForExecutionRelative = path.normalize(
      pathForExecution.startsWith(wp) ? pathForExecution.substring(wp.length) : pathForExecution,
    );
    // TODO: spawner
    if (process.platform === 'win32') {
      return (
        Object.entries(execEnvs)
          .map(kv => `${kv[0]}='${(kv[1] ?? '').replaceAll('"', '""')}'`)
          .join(' ') +
        " '" +
        pathForExecutionRelative.replaceAll('"', '""') +
        "' " +
        execParams.map(x => `'${x.replaceAll('"', '""')}'`).join(' ')
      ).trim();
    } else {
      return (
        Object.entries(execEnvs)
          .map(kv => `${kv[0]}='${(kv[1] ?? '').replaceAll("'", `'"'"'`)}'`)
          .join(' ') +
        " '" +
        pathForExecutionRelative.replaceAll("'", `'"'"'`) +
        "' " +
        execParams.map(x => `'${x.replaceAll("'", `'"'"'`)}'`).join(' ')
      ).trim();
    }
  }

  protected abstract _handleProcess(testRun: vscode.TestRun, runInfo: RunningExecutable): Promise<HandleProcessResult>;

  protected abstract _getDebugParamsInner(
    childrenToRun: readonly Readonly<AbstractTest>[],
    breakOnFailure: boolean,
  ): string[];

  /**
   * Can be overridden, some cases make it necessary
   */
  protected _splitTests(tests: readonly AbstractTest[]): (readonly AbstractTest[])[] {
    return [tests];
  }

  async getDebugParams(childrenToRun: readonly Readonly<AbstractTest>[], breakOnFailure: boolean): Promise<string[]> {
    const prependTestDebuggingArgs = await Promise.all(
      this.shared.prependTestDebuggingArgs.map(x => this.resolveText(x)),
    );
    return prependTestDebuggingArgs.concat(this._getDebugParamsInner(childrenToRun, breakOnFailure));
  }

  reloadTests(taskPool: TaskPool, cancellationToken: CancellationToken, lastModiTime?: number): Promise<void> {
    if (cancellationToken.isCancellationRequested) return Promise.resolve();

    // mutually exclusive lock
    return this._execItem.busy(async () => {
      return taskPool.scheduleTask(async () => {
        if (cancellationToken.isCancellationRequested) return Promise.resolve();

        this.shared.log.info('reloadTests', this.frameworkName, this.frameworkVersion, this.shared.path);

        lastModiTime = lastModiTime ?? (await getModiTime(this.shared.path));

        if (this._lastReloadTime === undefined || lastModiTime === undefined || this._lastReloadTime < lastModiTime) {
          this._sourceFilePathCache.clear(); // the paths might be different in the new build
          const prevTests = this._tests;
          this._tests = new Map();
          this._execItem.clearError();

          try {
            await this._reloadChildren(cancellationToken);
          } catch (e) {
            // the items of the previous tests are still in the tree: keep tracking them so a retry can reconcile
            for (const [id, test] of prevTests) if (!this._tests.has(id)) this._tests.set(id, test);
            throw e;
          }

          // only after success, otherwise a retry with the same mtime would be skipped
          this._lastReloadTime = lastModiTime;

          for (const test of prevTests.values()) {
            if (!this._getTest(test.id)) this.removeTest(test);
          }
        } else {
          this.shared.log.debug('reloadTests was skipped due to mtime', this.shared.path);
        }
      });
    });
  }

  private _testsFromTestsToRun(testsToRun: TestsToRun): AbstractTest[] | null {
    const testsToRunFinal: AbstractTest[] = [];

    for (const t of testsToRun.direct) {
      if (!t.hasStaticError) testsToRunFinal.push(t);
    }
    for (const t of testsToRun.parent) {
      if (t.hasStaticError || t.skipped) {
        /* skip */
      } else testsToRunFinal.push(t);
    }

    if (testsToRunFinal.length == 0 && !testsToRun.implicitAll) return null;

    return testsToRun.implicitAll ? null : testsToRunFinal;
  }

  async run(data: TestRunData, testsToRun: TestsToRun, workspaceTaskPool: TaskPool): Promise<void> {
    const testsToRunFinal: AbstractTest[] = [];

    for (const t of testsToRun.direct) {
      if (!t.hasStaticError) testsToRunFinal.push(t);
    }
    for (const t of testsToRun.parent) {
      if (t.hasStaticError || t.reportIfSkippedFirstOnly(data.testRun)) {
        /* skip */
      } else testsToRunFinal.push(t);
    }

    if (testsToRunFinal.length == 0 && !testsToRun.implicitAll) return;

    try {
      await this.runTasks('beforeEach', workspaceTaskPool, data.testRun.token);
      // TODO:future: test list might changes: await this.reloadTests(taskPool, data.testRun.token);
      // that case the testsToRunFinal should be after this block
    } catch (e) {
      const msg = errorToString(e);
      data.testRun.appendOutput(msg.replaceAll('\n', '\r\n') + '\r\n');
      const errorMsg = new vscode.TestMessage(msg);
      for (const test of testsToRun) {
        data.testRun.errored(test.item, errorMsg);
      }
      return;
    }

    try {
      if (!testsToRun.implicitAll) {
        const splittedForFramework = this._splitTests(testsToRunFinal);
        const splittedForMultirun = splittedForFramework.flatMap(v => this._splitTestSetForMultirunIfEnabled(v));
        const splittedFinal = splittedForMultirun.flatMap(b =>
          this._splitTestsToSmallEnoughSubsetsAndRemoveLooLongIds(b, data.testRun),
        ); //TODO:future merge with _splitTestSetForMultirunIfEnabled

        const runningBucketPromises = splittedFinal.map(b =>
          this._runInner(data, b, workspaceTaskPool).catch(err => {
            vscode.window.showWarningMessage(err.toString());
          }),
        );

        await Promise.allSettled(runningBucketPromises);
      } else {
        await this._runInner(data, null, workspaceTaskPool);
      }
    } catch (err) {
      vscode.window.showWarningMessage(err.toString());
    }

    try {
      await this.runTasks('afterEach', workspaceTaskPool, data.testRun.token);
    } catch (e) {
      const msg = errorToString(e);
      data.testRun.appendOutput(msg.replaceAll('\n', '\r\n') + '\r\n');
      const errorMsg = new vscode.TestMessage(msg);
      for (const test of testsToRun) {
        data.testRun.errored(test.item, errorMsg);
      }
      return;
    }
  }

  private static readonly _maxBusyRetry = 5;

  private _runInner(
    data: TestRunData,
    testsToRun: readonly AbstractTest[] | null,
    workspaceTaskPool: TaskPool,
  ): Promise<void> {
    return combine(data.taskPoolForExecutables.get(this), this.shared.parallelizationPool).scheduleTask(async () => {
      const runIfNotCancelled = (): Promise<void> => {
        if (data.testRun.token.isCancellationRequested) {
          this.shared.log.info('test was canceled:', this);
          return Promise.resolve();
        }
        return this._runProcess(data, testsToRun);
      };

      // the run has to be awaited (also when retried), otherwise its results could arrive after the test run has ended
      for (let retry = 1; ; ++retry) {
        try {
          return await workspaceTaskPool.scheduleTask(runIfNotCancelled);
        } catch (err) {
          if (isSpawnBusyError(err) && retry <= AbstractExecutable._maxBusyRetry) {
            this.shared.log.info('executable is busy, rescheduled: 2sec', retry, err);
            await promisify(setTimeout)(2000);
          } else {
            throw err;
          }
        }
      }
    });
  }

  /**
   * since the cloning executable feature for test listing and test running (not for discovery)
   * we should use this function which will make sure we are not working on the original file
   * if the feature is enabled
   */
  protected async _getPathForExecution(): Promise<string> {
    if (!this.shared.executableCloning) {
      return this.shared.path;
    }
    const origModiTime = await getModiTime(this.shared.path);
    if (origModiTime === undefined) {
      return this.shared.path; // no file exists, nothing to do
    }

    const clonePath = ExecCloner.generateClonePath(this.shared.path);
    const cloneModiTime = await getModiTime(clonePath);

    if (cloneModiTime === undefined || cloneModiTime < origModiTime) {
      await fs.promises.copyFile(this.shared.path, clonePath, fs.constants.COPYFILE_FICLONE);
    }

    return clonePath;
  }

  private async _runProcess(data: TestRunData, childrenToRun: readonly AbstractTest[] | null): Promise<void> {
    const execParams = await this._getRunParams(childrenToRun);
    const pathForExecution = await this._getPathForExecution();

    let builderProps: TMA.TestMateProcessBuilder = {
      cmd: pathForExecution,
      args: execParams,
      cwd: this.shared.options.cwd,
      env: this.shared.options.env,
    };

    if (data.testRunHandler?.mapTestRunProcessBuilder) {
      builderProps = await data.testRunHandler.mapTestRunProcessBuilder(builderProps);
      this.shared.log.info('mapTestRunProcessBuilder', builderProps);
    }

    const builder = new SpawnBuilder(
      this.shared.spawnerForExecution,
      builderProps.cmd,
      builderProps.args,
      { ...this.shared.options, cwd: builderProps.cwd, env: builderProps.env },
      undefined,
    );

    if (data.testRunHandler?.beginProcess) {
      try {
        await data.testRunHandler.beginProcess(builderProps);
      } catch (e) {
        this.shared.log.error('profileRunHandler.beginProcess', e);
      }
    }

    this.shared.log.info('proc starting', pathForExecution, execParams, this.shared.path);

    const runInfo = await RunningExecutable.create(builder, childrenToRun, data.testRun.token, this.shared);

    data.testRun.appendOutput(runInfo.getProcStartLine());

    this.shared.log.info('proc started', runInfo.process.pid, pathForExecution, builder.options, execParams);

    runInfo.setPriorityAsync(this.shared.log);

    runInfo.process.on('error', (err: Error) => {
      this.shared.log.error('process error event:', err, this);
    });

    {
      let trigger: (cause: 'reschedule' | 'closed' | 'timeout') => void;

      const changeConn = this.shared.shared.onDidChangeExecRunningTimeout(() => {
        trigger('reschedule');
      });

      runInfo.process.once('close', (...args) => {
        this.shared.log.info('proc close:', pathForExecution, args);
        trigger('closed');
      });

      const schedule = async (): Promise<void> => {
        let timer: NodeJS.Timeout | undefined = undefined;
        const cause_1 = await new Promise<'reschedule' | 'closed' | 'timeout'>(resolve => {
          trigger = resolve;

          if (this.shared.execRunningTimeout !== null) {
            const elapsed = Date.now() - runInfo.startTime;
            const left = Math.max(0, this.shared.execRunningTimeout - elapsed);
            timer = setTimeout(resolve, left, 'timeout');
          }
        });
        // otherwise it would keep the closure alive until the timeout, and a reschedule would add one more
        clearTimeout(timer);
        if (cause_1 === 'closed') {
          return Promise.resolve();
        } else if (cause_1 === 'timeout') {
          runInfo.killProcess(this.shared.execRunningTimeout);
          return Promise.resolve();
        } else if (cause_1 === 'reschedule') {
          return schedule();
        } else {
          throw new Error('unknown case: ' + cause_1);
        }
      };

      schedule().finally(() => {
        changeConn.dispose();
      });
    }

    try {
      const { unexpectedTests, expectedToRunAndFoundTests, leftBehindBuilder } = await this._handleProcess(
        data.testRun,
        runInfo,
      );
      const result = await runInfo.result;

      data.testRun.appendOutput(runInfo.getProcStopLine(result));

      if (result.value === ExecutableRunResultValue.Errored) {
        this.shared.log.warn(result.toString(), result, runInfo, this);
        data.testRun.appendOutput(runInfo.runPrefix + '❌ Executable run is finished with error.\r\n');
        data.testRun.appendOutput(
          runInfo.runPrefix +
            [runInfo.spawnBuilder.cmd, ...runInfo.spawnBuilder.args].map(x => `"${x}"`).join(' ') +
            '\r\n',
        );
      }

      // the output can end right after the result was reported but before the test case was closed
      if (leftBehindBuilder && !leftBehindBuilder.built) {
        switch (result.value) {
          case ExecutableRunResultValue.OK:
            {
              this.shared.log.errorS('builder should not left behind if no problem', this, leftBehindBuilder);
              leftBehindBuilder.addReindentedOutput(0, '❗️ Test run has been cancelled by user.');
              leftBehindBuilder.errored();
            }
            break;
          case ExecutableRunResultValue.CancelledByUser:
            {
              this.shared.log.info('Test run has been cancelled by user. ✋', leftBehindBuilder);
              leftBehindBuilder.addReindentedOutput(0, '❓ Test run has been cancelled by user.');
              leftBehindBuilder.errored();
            }
            break;
          case ExecutableRunResultValue.TimeoutByUser:
            {
              this.shared.log.info('Test has timed out. See `test.runtimeLimit` for details.', leftBehindBuilder);
              leftBehindBuilder.addReindentedOutput(0, '❗️ Test has timed out. See `test.runtimeLimit` for details.');
              leftBehindBuilder.errored();
            }
            break;
          case ExecutableRunResultValue.Errored:
            {
              this.shared.log.warn('Test has ended unexpectedly.', result, leftBehindBuilder);
              leftBehindBuilder.addReindentedOutput(0, '❗️ Test has ended unexpectedly: ' + result.toString());
              leftBehindBuilder.errored();
            }
            break;
        }
        leftBehindBuilder.build();
      }

      if (result.value === ExecutableRunResultValue.Errored && runInfo.childrenToRun) {
        // the process failed before these could report anything: for example it couldn't be started
        const reported = new Set<Readonly<AbstractTest>>(expectedToRunAndFoundTests);
        if (leftBehindBuilder) reported.add(leftBehindBuilder.test);
        const msg = new vscode.TestMessage('Executable run is finished with error: ' + result.toString());
        for (const test of runInfo.childrenToRun) if (!reported.has(test)) data.testRun.errored(test.item, msg);
      }

      const hasMissingTest =
        runInfo.childrenToRun && expectedToRunAndFoundTests.length < runInfo.childrenToRun.length && result.Ok;
      const hasNewTest = unexpectedTests.length > 0;

      if (hasMissingTest || hasNewTest) {
        // exec probably has changed
        this.reloadTests(this.shared.taskPool, this.shared.cancellationToken).catch((reason: Error) => {
          // Suite possibly deleted: It is a dead suite but this should have been handled elsewhere
          this.shared.log.error('reloading-error: ', reason);
        });
      }

      if (data.testRunHandler?.endProcess) {
        try {
          await data.testRunHandler.endProcess(
            builderProps,
            result.value,
            [...unexpectedTests.map(x => x.item), ...expectedToRunAndFoundTests.map(x => x.item)],
            runInfo.process,
          );
        } catch (e) {
          this.shared.log.error('profileRunHandler.endProcess', e);
        }
      }
    } catch (e) {
      debugBreak(); // we really shouldnt be here
      this.shared.log.exceptionS(e);
    } finally {
      this.shared.log.info('proc finished:', pathForExecution);
    }
  }

  async runTasks(
    type: 'beforeEach' | 'afterEach',
    taskPool: TaskPool,
    cancellationToken: CancellationToken,
  ): Promise<void> {
    if (this.shared.runTask[type]?.length) {
      return taskPool.scheduleTask(async () => {
        try {
          // sequential execution of tasks
          for (const taskName of this.shared.runTask[type] || []) {
            const exitCode = await this.shared.executeTask(taskName, this.shared.varToValue, cancellationToken);

            if (exitCode !== undefined && exitCode !== 0) {
              throw Error(`Task "${taskName}" has returned with exitCode(${exitCode}) != 0.`);
            } else {
              try {
                await vscode.commands.executeCommand<string>('workbench.panel.testResults.view.focus');
              } catch (e) {
                this.shared.log.errorS('command:workbench.panel.testResults.view.focus', e);
              }
            }
          }
        } catch (cause) {
          throw Error(
            `One of the tasks of the \`testMate.test.advancedExecutables:runTask.${type}\` array has failed.`,
            { cause },
          );
        }
      });
    }
  }

  // the same few files are resolved for every test and every failure, and resolving can mean many fs calls
  private _sourceFilePathCache = new Map<string, Promise<string>>();

  findSourceFilePath(file: string | undefined): Promise<string | undefined> {
    if (typeof file != 'string') return Promise.resolve(undefined);

    let resolved = this._sourceFilePathCache.get(file);
    if (resolved === undefined) {
      resolved = this._findSourceFilePathUncached(file);
      this._sourceFilePathCache.set(file, resolved);
      resolved.catch(() => this._sourceFilePathCache.delete(file));
    }
    return resolved;
  }

  private async _findSourceFilePathUncached(file: string): Promise<string> {
    // normalize before apply resolvedSourceFileMap because it is normalize too
    // this is for better platform independent resolution
    const normalizedFileInput = pathlib.normalize(file);
    let resolved = normalizedFileInput;
    const keys = Object.keys(this.shared.resolvedSourceFileMap);
    if (keys.length > 0) {
      // REMARK: this logic dos not guarantee that the `normalizedFileInput` is actually absolute
      // we just assume that most ofe the cases it is relative.
      let relativeFileInput = normalizedFileInput;
      let absoluteFileInput = normalizedFileInput;
      if (pathlib.isAbsolute(normalizedFileInput)) {
        relativeFileInput = pathlib.relative(this.shared.workspacePath, normalizedFileInput);
      } else {
        absoluteFileInput = pathlib.join(this.shared.workspacePath, normalizedFileInput);
      }

      const strategyKey = '$strategy';
      const strategy = this.shared.resolvedSourceFileMap[strategyKey] ?? 'legacy';
      if (strategy === 'legacy') {
        resolved = normalizedFileInput;
        for (const m of keys) {
          if (m === strategyKey) continue;
          resolved = resolved.replace(m, this.shared.resolvedSourceFileMap[m]); // Note: it just replaces the first occurence
        }
      } else if (strategy === 'starts-with') {
        for (const m of keys) {
          if (m === strategyKey) continue;
          if (pathlib.isAbsolute(m)) {
            if (absoluteFileInput.startsWith(m)) {
              resolved = absoluteFileInput.replace(m, this.shared.resolvedSourceFileMap[m]); // Note: it just replaces the first occurence
              break;
            }
          } else {
            if (relativeFileInput.startsWith(m)) {
              resolved = relativeFileInput.replace(m, this.shared.resolvedSourceFileMap[m]); // Note: it just replaces the first occurence
              break;
            }
          }
        }
      } else if (strategy === 'replace-first') {
        for (const m of keys) {
          if (m === strategyKey) continue;
          if (pathlib.isAbsolute(m)) {
            if (absoluteFileInput.includes(m)) {
              resolved = absoluteFileInput.replace(m, this.shared.resolvedSourceFileMap[m]); // Note: it just replaces the first occurence
              break;
            }
          } else {
            if (relativeFileInput.includes(m)) {
              resolved = relativeFileInput.replace(m, this.shared.resolvedSourceFileMap[m]); // Note: it just replaces the first occurence
              break;
            }
          }
        }
      } else if (strategy === 'regex-relative') {
        for (const m of keys) {
          if (m === strategyKey) continue;
          const match = applyRegexpWithSubstitution(
            new RegExp(m),
            relativeFileInput,
            this.shared.resolvedSourceFileMap[m],
          );
          if (match !== null) {
            resolved = match;
            break;
          }
        }
      } else if (strategy === 'regex-absolute') {
        for (const m of keys) {
          if (m === strategyKey) continue;
          const match = applyRegexpWithSubstitution(
            new RegExp(m),
            absoluteFileInput,
            this.shared.resolvedSourceFileMap[m],
          );
          if (match !== null) {
            resolved = match;
            break;
          }
        }
      } else {
        this.log.errorS('unexpected strategy', strategy);
      }
    }

    resolved = await this._findFilePath(resolved);

    this.shared.log.debug('findSourceFilePath:', file, '=>', resolved);

    resolved = pathlib.normalize(resolved);

    return resolved;
  }

  private async _findFilePath(path: string): Promise<string> {
    if (pathlib.isAbsolute(path)) return path;

    const directoriesToCheck: string[] = [];

    const cwd = this.shared.options.cwd?.toString();

    if (cwd && !this.shared.path.startsWith(cwd)) {
      directoriesToCheck.push(cwd);
    }

    if (
      !this.shared.path.startsWith(this.shared.workspaceFolder.uri.fsPath) &&
      (!cwd || !cwd.startsWith(this.shared.workspaceFolder.uri.fsPath))
    ) {
      directoriesToCheck.push(this.shared.workspaceFolder.uri.fsPath);
    }

    directoriesToCheck.push(pathlib.dirname(this.shared.path));

    const found = await getAbsolutePath(path, directoriesToCheck);

    return found || path;
  }

  protected processStdErr(testRun: vscode.TestRun, runPrefix: string, str: string): void {
    if (this.shared.stderrDecorator) {
      testRun.appendOutput(runPrefix + '⬇ std::cerr:\r\n');
    }
    if (str.startsWith('\n')) str = str.substring(1);
    if (str.endsWith('\n')) str = str.substring(0, str.length - 1);
    const indented = reindentStr(0, 2, str);
    testRun.appendOutput(indented.map(x => runPrefix + x + '\r\n').join(''));
    if (this.shared.stderrDecorator) {
      testRun.appendOutput(runPrefix + '⬆ std::cerr\r\n');
    }
  }
}

export interface HandleProcessResult {
  unexpectedTests: readonly Readonly<AbstractTest>[];
  expectedToRunAndFoundTests: readonly Readonly<AbstractTest>[];
  leftBehindBuilder?: Readonly<TestResultBuilder<AbstractTest>>;
}

class ExecutableGroup {
  constructor(private readonly executable: AbstractExecutable<AbstractTest>) {}

  private _busyCounter = 0;
  private _item: vscode.TestItem | undefined | null = undefined;
  private _itemForStaticError: vscode.TestItem | undefined = undefined;
  // we need to be exclusive because we save prevTests
  private _lock = Promise.resolve();

  getItem(): vscode.TestItem | undefined {
    return this._item ?? undefined;
  }

  setItem(item: vscode.TestItem) {
    if (this._item !== undefined) {
      // multiple items for the same exec: advanced grouping case
      if (this._item !== null && this._item !== item) {
        this.executable.shared.testController.setParent(this._item, undefined);
        this._item = null;
      }
    } else {
      this._item = item;
      this.executable.shared.testController.setParent(this._item, this.executable);
      if (this._busyCounter > 0) this._item.busy = true;
    }
  }

  // makes the item spinning
  busy(func: () => Promise<void>): Promise<void> {
    if (this._busyCounter++ === 0 && this._item) this._item.busy = true;
    const lock = this._lock.then(func).finally(() => {
      if (--this._busyCounter === 0) {
        if (this._item) {
          this._item.busy = false;
        }
      }
    });
    this._lock = lock.catch(() => {});
    return lock;
  }

  async setError(label: string, message: string): Promise<void> {
    const l = label + ': ' + message;
    if (this._item) {
      this._item.error = l;
      this.removeSpecialItem();
    } else {
      if (!this._itemForStaticError) {
        this._itemForStaticError = await this.executable.shared.testController.createOrReplace(
          undefined,
          this.executable.shared.path,
          this.executable.shared.path,
          undefined,
          undefined,
          undefined,
        );
      }
      this._itemForStaticError.error = l;
    }
  }

  clearError(): void {
    if (this._item) this._item.error = undefined;
    this.removeSpecialItem();
  }

  private removeSpecialItem(): void {
    if (this._itemForStaticError) {
      this.executable.shared.testController
        .getChildCollection(this._itemForStaticError.parent)
        .delete(this._itemForStaticError.id);
      this._itemForStaticError = undefined;
    }
  }
}

///

export class TestsToRun {
  readonly direct: AbstractTest[] = []; // test is drectly included, should be run even if it is skipped
  readonly parent: AbstractTest[] = []; // tests included because one of the ascendant was directly included
  implicitAll: boolean = false;

  *[Symbol.iterator](): Iterator<AbstractTest> {
    for (const i of this.direct) yield i;
    for (const i of this.parent) yield i;
  }
}

///

export class ExecCloner {
  private constructor() {}

  public static readonly prefix = '.';
  public static readonly suffix = '.TestMate.execClone.tmp';

  public static generateClonePath(path: string): string {
    const { dir, base } = pathlib.parse(path);
    return pathlib.join(dir, this.prefix + base + this.suffix);
  }
}

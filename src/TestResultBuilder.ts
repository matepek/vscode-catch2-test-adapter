import * as vscode from 'vscode';
import * as ansi from 'ansi-colors';

import { parseLine, toWorkspaceRelative } from './Util';
import { AbstractTest, SubTest } from './framework/AbstractTest';
import { debugBreak } from './util/DevelopmentHelper';
import { Logger } from './Logger';

type TestResult = 'skipped' | 'failed' | 'errored' | 'passed';

/** the style of the result in the output, shared by the frameworks which print their own result line */
export const resultStyle: Record<TestResult, (s: string) => string> = {
  passed: s => ansi.greenBright(s),
  failed: s => ansi.bold.red(s),
  skipped: s => ansi.yellow(s),
  errored: s => ansi.bold.bgRed(s),
};

/** the location in the output: ` @ relative/path:line` */
export const formatLocation = (
  workspacePath: string,
  file: string | undefined,
  line: number | string | undefined,
): string => {
  if (!file) return '';
  const lineSuffix = line !== undefined && line !== '' ? `:${line}` : '';
  return ansi.dim(` @ ${toWorkspaceRelative(workspacePath, file)}${lineSuffix}`);
};

export const addOutputForTestRun = (
  testRun: vscode.TestRun,
  runPrefix: string,
  level: number,
  indent: number,
  reindent: boolean,
  ...msgs: string[]
): void => {
  const lines = formatStr(level + indent, reindent, ...msgs);

  //this._outputLines.push(...lines);

  testRun.appendOutput(lines.map(x => runPrefix + x + '\r\n').join(''));
};

// TODO:shared variable to control and colorization  vscode.window.activeColorTheme.kind;
// also gtest could be colorized if we change the processor

export class TestResultBuilder<T extends AbstractTest = AbstractTest> {
  constructor(
    readonly test: T,
    readonly testRun: vscode.TestRun,
    private readonly runPrefix: string,
    private readonly addBeginEndMsg: boolean,
    readonly level = 0,
  ) {
    this.log = this.test.log;
  }

  readonly log: Logger;

  private readonly _messages: vscode.TestMessage[] = [];
  private _result: TestResult | undefined = undefined;
  //private readonly _outputLines: string[] = [];

  started(): void {
    this.log.info('Test', this.test.id, 'has started.');
    this.testRun.started(this.test.item);

    if (this.addBeginEndMsg) {
      const locStr = this.getLocationAtStr(this.test.file, this.test.line, true);
      if (this.level === 0) {
        this.addReindentedOutput(0, ansi.bold(`[ RUN      ] \`${ansi.italic(this.test.id)}\``) + `${locStr}`);
      } else {
        this.addReindentedOutput(-1, ansi.dim('├') + '`' + ansi.italic(this.test.id) + '`' + locStr);
      }
    }
  }

  passed(force: boolean = false): void {
    if (this._result === undefined || force) this._result = 'passed';
  }

  failed(): void {
    if (this._result !== 'errored') this._result = 'failed';
  }

  errored(): void {
    this._result = 'errored';
  }

  skipped(): void {
    this._result = 'skipped';
  }

  private _duration: number | undefined = undefined;

  setDurationMilisec(duration: number | undefined): void {
    // 0 is valid: for example "(0 ms)"
    if (duration !== undefined && Number.isFinite(duration) && duration >= 0) this._duration = duration;
  }

  addReindentedOutput(indent: number, ...msgs: string[]): void {
    return addOutputForTestRun(this.testRun, this.runPrefix, this.level, indent, true, ...msgs);
  }

  addOutput(indent: number, ...msgs: string[]): void {
    return addOutputForTestRun(this.testRun, this.runPrefix, this.level, indent, false, ...msgs);
  }

  ///

  private static _getLocation(
    file: string | undefined,
    line: number | string | undefined,
  ): vscode.Location | undefined {
    if (file) {
      const lineP = parseLine(line);
      if (typeof lineP == 'number') {
        return new vscode.Location(vscode.Uri.file(file), new vscode.Range(lineP - 1, 0, lineP, 0));
      }
    }
    return undefined;
  }

  getLocationAtStr(file: string | undefined, line: number | string | undefined, lineIsZeroBased: boolean): string {
    let lineNum: number | undefined = undefined;
    parseLine(line, l => (lineNum = l + (lineIsZeroBased ? 1 : 0)));
    return formatLocation(this.test.exec.shared.workspacePath, file, lineNum);
  }

  async addDiffMessage(
    file: string | undefined,
    line: number | string | undefined,
    message: string,
    expected: string,
    actual: string,
  ): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    const msg = vscode.TestMessage.diff(message, expected, actual);
    msg.location = TestResultBuilder._getLocation(file, line);
    this._messages.push(msg);
  }

  async addExpressionMsg(
    file: string | undefined,
    line: string | undefined,
    original: string,
    expanded: string,
    type: string | undefined,
    ...message: string[]
  ): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    if (original !== expanded) {
      await this.addMessage(file, line, '`' + expanded + '`', ...message);
    } else {
      await this.addMessage(file, line, 'failed', ...message);
    }

    const loc = this.getLocationAtStr(file, line, false);
    if (type === undefined) {
      this.addReindentedOutput(1, `Expression ${ansi.red('failed')}${loc}:`);
    } else {
      this.addReindentedOutput(1, `Expression ${type}(...) ${ansi.red('failed')}${loc}:`);
    }
    if (original !== expanded) {
      this.addReindentedOutput(2, '❕ Original:  ' + original);
      this.addReindentedOutput(2, '❗️ Expanded:  ' + expanded);
    } else {
      this.addReindentedOutput(2, '❗️ Evaluated: ' + expanded);
    }
    for (const m of message) {
      this.addReindentedOutput(2, m);
    }
  }

  async addMessageWithOutput(
    file: string | undefined,
    line: number | string | undefined,
    title: string,
    ...message: string[]
  ): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    await this.addMessage(file, line, [`${title}`, ...message].join('\r\n'));
    const loc = this.getLocationAtStr(file, line, false);
    this.addReindentedOutput(1, `${title}${loc}${message.length ? ':' : ''}`);
    this.addReindentedOutput(2, ...message);
  }

  async addMessage(file: string | undefined, line: number | string | undefined, ...message: string[]): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    const msg = new vscode.TestMessage(message.join('\r\n'));
    msg.location = TestResultBuilder._getLocation(file, line);
    this._messages.push(msg);
  }

  async addMarkdownMsg(
    file: string | undefined,
    line: number | string | undefined,
    ...message: string[]
  ): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    const msg = new vscode.TestMessage(new vscode.MarkdownString(message.join('\r\n\n')));
    msg.location = TestResultBuilder._getLocation(file, line);
    this._messages.push(msg);
  }

  async addQuoteWithLocation(
    file: string | undefined,
    line: number | string | undefined,
    title: string,
    ...message: string[]
  ): Promise<void> {
    file = await this.test.exec.findSourceFilePath(file);
    const loc = this.getLocationAtStr(file, line, false);
    this.addReindentedOutput(1, `${title}${loc}${message.length ? ':' : ''}`);
    this.addReindentedOutput(2, ...message);
  }

  ///

  private coloredResult(): string {
    switch (this._result) {
      case 'passed':
        return '[' + resultStyle.passed('       OK ') + ']';
      case 'failed':
        return '[' + resultStyle.failed('  FAILED  ') + ']';
      case 'skipped':
        return '[' + resultStyle.skipped('  SKIPPED ') + ']';
      case 'errored':
        return '[' + resultStyle.errored('  ERRORED ') + ']';
      case undefined:
        return '';
    }
  }

  endMessage(): void {
    if (this.addBeginEndMsg) {
      const d =
        this._duration !== undefined ? ansi.dim(` in ${Math.round(this._duration * 1000) / 1000000} second(s)`) : '';

      if (this.level === 0) {
        this.addReindentedOutput(0, `${this.coloredResult()} \`${ansi.italic(this.test.id)}\`` + `${d}`, '');
      }
    }
  }

  ///

  build(): void {
    this.log.info('Test', this.test.id, 'has stopped.');

    if (this._built) {
      debugBreak();
      throw Error('TestEventBuilder should not be built again');
    }
    if (this._result === undefined) {
      debugBreak();
      throw Error('TestEventBuilder state was not set for test: ' + this.test.id);
    }

    this.endMessage();

    const messages = this._messages;
    // const messages = [];
    // if (this.level === 0) {
    //   messages.push(...this._message);
    //   for (const sub of this.getSubTestResultBuilders()) messages.push(...sub._message);
    // }

    switch (this._result) {
      case undefined:
        throw Error('result is not finalized');
      case 'errored':
        this.testRun.errored(this.test.item, messages, this._duration);
        break;
      case 'failed':
        this.testRun.failed(this.test.item, messages, this._duration);
        break;
      case 'skipped':
        this.testRun.skipped(this.test.item);
        break;
      case 'passed':
        this.testRun.passed(this.test.item, this._duration);
        break;
    }

    this._built = true;
  }

  private _built = false;

  get built(): boolean {
    return this._built;
  }

  ///

  private readonly _subTestResultBuilders: TestResultBuilder[] = [];

  *getSubTestResultBuilders(): IterableIterator<TestResultBuilder> {
    for (const b of this._subTestResultBuilders) {
      yield b;
      for (const subB of b.getSubTestResultBuilders()) yield subB;
    }
  }

  createSubTestBuilder(test: SubTest): TestResultBuilder {
    const subTestBuilder = new TestResultBuilder(test, this.testRun, this.runPrefix, true, this.level + 1);
    this._subTestResultBuilders.push(subTestBuilder);
    return subTestBuilder;
  }
}

///

const indentPrefix = (level: number) => ansi.dim('│ '.repeat(level));

const formatStr = (indent_lvl: number, reindent: boolean, ...strs: string[]) => {
  strs = strs.flatMap(x => x.split(/\r?\n/));
  if (reindent) {
    strs = reindentLines(strs);
  }
  return strs.map(l => indentPrefix(indent_lvl) + l);
};

/** removes the common indentation of the lines */
export const reindentLines = (lines: string[]): string[] => {
  let indent = 9999;
  lines.forEach(l => {
    let spaces = 0;
    while (spaces < l.length && l[spaces] === ' ') ++spaces;
    // a blank line would make the common indentation 0
    if (spaces < l.length) indent = Math.min(indent, spaces);
  });
  const reindented = lines.map(l => l.substring(indent).trimEnd());
  return reindented;
};

import * as vscode from 'vscode';
import { AbstractTest } from './framework/AbstractTest';
import { parseLine } from './Util';
import { AbstractExecutable } from './framework/AbstractExecutable';

///

export type TestItemParent = vscode.TestItem | undefined;

export interface FilePathResolver {
  /**
   *
   * @param file don't have to be normalized
   * @returns normalized file path
   */
  findSourceFilePath(file: string | undefined): Promise<string | undefined>;
}

export class TestItemManager {
  constructor(private controller: vscode.TestController) {}

  getChildCollection(item: vscode.TestItem | undefined): vscode.TestItemCollection {
    return item ? item.children : this.controller.items;
  }

  createOrReplace(
    parent: vscode.TestItem | undefined,
    testId: string,
    label: string,
    file: string | undefined,
    line: string | number | undefined,
    testData: AbstractTest | undefined,
  ): vscode.TestItem {
    const id = testId;
    const uri: vscode.Uri | undefined = file ? vscode.Uri.file(file) : undefined;
    const item = this.controller.createTestItem(id, label, uri);
    if (uri) {
      parseLine(line, l => (item.range = new vscode.Range(l - 1, 0, l, 0)));
    }
    if (testData) this.testItem2test.set(item, testData);
    else {
      this.testItem2test.delete(item);
      if (!this.parents.has(item)) this.parents.set(item, undefined);
    }

    if (parent) {
      parent.children.delete(item.id);
      parent.children.add(item);
    } else if (parent === undefined) {
      this.controller.items.delete(item.id);
      this.controller.items.add(item);
    }

    return item;
  }

  private readonly testItem2test = new WeakMap<vscode.TestItem, AbstractTest>();
  private readonly parents = new WeakMap<vscode.TestItem, AbstractExecutable | undefined>();

  has(item: vscode.TestItem): boolean {
    return this.testItem2test.has(item) || this.parents.has(item);
  }

  isParent(item: vscode.TestItem): boolean {
    return this.parents.has(item);
  }

  setParent(item: vscode.TestItem, exec: AbstractExecutable | undefined): void {
    this.parents.set(item, exec);
  }

  mapToTest(item: vscode.TestItem): AbstractTest | undefined {
    return this.testItem2test.get(item);
  }

  mapToTestOrExec(item: vscode.TestItem): [AbstractTest | undefined, undefined | AbstractExecutable] {
    const t = this.testItem2test.get(item);
    if (t) return [t, undefined];
    const p = this.parents.get(item);
    if (p) return [undefined, p];
    return [undefined, undefined];
  }

  removeFromParent(item: vscode.TestItem): void {
    if (!this.testItem2test.delete(item)) this.parents.delete(item);
    this.getChildCollection(item.parent).delete(item.id);
  }

  findPath(path: string[]): vscode.TestItem | undefined {
    let curr = undefined;
    for (const p of path) {
      const currNext = this.getChildCollection(curr).get(p);
      if (currNext === undefined) return undefined;
      curr = currNext;
    }
    return curr;
  }

  async update(
    item: vscode.TestItem,
    file: string | undefined,
    line: string | undefined,
    fileResolver: FilePathResolver,
    label: string | null,
    description: string | undefined | null,
    tags: vscode.TestTag[] | null,
  ): Promise<vscode.TestItem> {
    const resolvedFile = await fileResolver.findSourceFilePath(file);
    const resolvedFileUri = resolvedFile ? vscode.Uri.file(resolvedFile) : undefined;

    if (item.uri?.fsPath !== resolvedFileUri?.fsPath) {
      const newItem = this.createOrReplace(
        item.parent,
        item.id,
        label !== null ? label : item.label,
        resolvedFile,
        line,
        this.mapToTest(item),
      );

      item.children.forEach(c => newItem.children.add(c));
      newItem.description = description !== null ? description : item.description;
      newItem.tags = tags !== null ? tags : item.tags;
      newItem.error = item.error;
      newItem.busy = item.busy;
      newItem.canResolveChildren = item.canResolveChildren;

      return newItem;
    } else {
      if (line === undefined) {
        if (item.range) item.range = undefined;
      } else if (item.range === undefined || (item.range.start.line + 1).toString() !== line) {
        const lineP = parseLine(line);
        if (lineP) item.range = new vscode.Range(lineP - 1, 0, lineP, 0);
      }

      if (label !== null && item.label !== label) item.label = label;
      if (description !== null && item.description !== description) item.description = description;
      // every assignment is sent to the UI, and most reloads don't change anything
      if (tags !== null && !sameTags(item.tags, tags)) item.tags = tags;

      return item;
    }
  }

  *enumerateDescendants(item: vscode.TestItem): IterableIterator<vscode.TestItem> {
    for (const [_, c] of item.children) {
      yield c;
      for (const cc of this.enumerateDescendants(c)) {
        yield cc;
      }
    }
  }
}

const sameTags = (a: readonly vscode.TestTag[], b: readonly vscode.TestTag[]): boolean =>
  a.length === b.length && a.every((t, i) => t.id === b[i].id);

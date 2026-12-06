import * as assert from 'assert';
import * as vscode from 'vscode';
import { Log } from 'vscode-test-adapter-util';

import { LlvmCovFileCoverage } from '../src/coverage/llvm-cov';

///

type Segment = [number, number, number, boolean, boolean, boolean];
type Branch = [number, number, number, number, number, number];

/** the previous implementation: every branch is checked for every segment */
function referenceStatements(segments: Segment[], branches: Branch[]): string[] {
  const unassigned = new Set<{ branch: vscode.BranchCoverage; startPos: vscode.Position }>();
  for (const b of branches) {
    const range = new vscode.Range(b[0] - 1, b[1] - 1, b[2] - 1, b[3] - 1);
    const startPos = new vscode.Position(b[0] - 1, b[1] - 1);
    unassigned.add({ branch: new vscode.BranchCoverage(b[4], range), startPos });
    unassigned.add({ branch: new vscode.BranchCoverage(b[5], range), startPos });
  }
  const details: vscode.StatementCoverage[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const [line, col, count, hasCount, , isGap] = segments[i];
    const [endLine, endCol] = segments[i + 1];
    if (!hasCount || isGap) continue;
    if (line > endLine || (line === endLine && col >= endCol)) continue;
    const range = new vscode.Range(line - 1, col - 1, endLine - 1, endCol - 1);
    const brs: vscode.BranchCoverage[] = [];
    for (const item of unassigned) {
      if (range.contains(item.startPos)) {
        brs.push(item.branch);
        unassigned.delete(item);
      }
    }
    details.push(new vscode.StatementCoverage(count, range, brs.length ? brs : undefined));
  }
  const orphans = new Map<number, vscode.BranchCoverage[]>();
  for (const item of unassigned) {
    const l = orphans.get(item.startPos.line) ?? [];
    l.push(item.branch);
    orphans.set(item.startPos.line, l);
  }
  for (const [line, brs] of orphans) {
    const total = brs.reduce((sum, b) => sum + (typeof b.executed === 'number' ? b.executed : 0), 0);
    details.push(new vscode.StatementCoverage(total, new vscode.Range(line, 0, line, 1), brs));
  }
  return normalize(details);
}

const rangeStr = (r: vscode.Range | vscode.Position | undefined): string =>
  r instanceof vscode.Range ? `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}` : String(r);

/** the order of the statements and of their branches doesn't matter */
function normalize(details: vscode.FileCoverageDetail[]): string[] {
  return details
    .map(d => {
      if (!(d instanceof vscode.StatementCoverage)) return 'other';
      const brs = (d.branches ?? []).map(b => `${b.executed}@${rangeStr(b.location)}`).sort();
      return `${d.executed}|${rangeStr(d.location)}|${brs.join(',')}`;
    })
    .sort();
}

const log = { error: (...args: unknown[]) => assert.fail(args.map(String).join(' ')) } as unknown as Log;

async function loadStatements(segments: Segment[], branches: Branch[]): Promise<string[]> {
  const zero = new vscode.TestCoverageCount(0, 0);
  const coverage = new LlvmCovFileCoverage(
    vscode.Uri.file('/x/a.cpp'),
    zero,
    zero,
    zero,
    log,
    { segments, branches },
    [],
  );
  const token = new vscode.CancellationTokenSource().token;
  return normalize(await coverage.load(token));
}

// deterministic pseudo random numbers (mulberry32)
const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function generate(seed: number): { segments: Segment[]; branches: Branch[] } {
  const rnd = random(seed);
  const int = (max: number): number => Math.floor(rnd() * max);
  const segments: Segment[] = [];
  let line = 1;
  let col = 1;
  for (let i = 0, n = 2 + int(60); i < n; ++i) {
    // like llvm-cov: sorted, sometimes on the same line, sometimes the same position twice
    if (rnd() < 0.5) line += int(3);
    else col += int(10);
    if (rnd() < 0.3) col = 1 + int(5);
    segments.push([line, col, int(5), rnd() < 0.8, true, rnd() < 0.15]);
  }
  const branches: Branch[] = [];
  for (let i = 0, n = int(40); i < n; ++i) {
    if (rnd() < 0.4 && segments.length) {
      // exactly at the start of a segment: shared with the end of the previous one
      const s = segments[int(segments.length)];
      branches.push([s[0], s[1], s[0], s[1] + 3, int(4), int(4)]);
    } else {
      const l = 1 + int(line + 2);
      const c = 1 + int(30);
      branches.push([l, c, l, c + 2, int(4), int(4)]);
    }
  }
  return { segments, branches };
}

describe('LlvmCovFileCoverage', function () {
  it('assigns the branches to the statements like the previous implementation', async function () {
    for (let seed = 1; seed <= 300; ++seed) {
      const { segments, branches } = generate(seed);
      assert.deepStrictEqual(
        await loadStatements(segments, branches),
        referenceStatements(segments, branches),
        `seed ${seed}`,
      );
    }
  });

  it('assigns a branch at a shared boundary to the first statement', async function () {
    const segments: Segment[] = [
      [1, 1, 3, true, true, false],
      [1, 10, 5, true, true, false],
      [2, 1, 0, false, false, false],
    ];
    const branches: Branch[] = [[1, 10, 1, 12, 1, 2]];
    const statements = await loadStatements(segments, branches);
    assert.deepStrictEqual(statements, ['3|0:0-0:9|1@0:9-0:11,2@0:9-0:11', '5|0:9-1:0|']);
  });
});

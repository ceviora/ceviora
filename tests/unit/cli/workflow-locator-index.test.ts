// @vitest-environment node
/**
 * `locator` finds the entry of a mapping through an index built once per mapping (yaml scans a mapping for each key, so
 * a file with tens of thousands of jobs took far longer than the 10 s of the isolated thread). The answers are the same
 * as the ones of the scan it replaces, which is kept here as the oracle, for every path of a document that has the
 * odd cases (a repeated key, a number or a null or `.nan` key, an alias, a set, an ordered map, a block literal).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineCounter, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory, locator } from '../../../cli/lib/workflow-audit.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

/** CPU time of `fn` in ms (this thread only): it does not grow when other test files run at the same time. */
function cpuMs(fn: () => void) {
  const before = process.threadCpuUsage();
  fn();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
}

type Path = Array<string | number>;

/** The scan that `locator` replaced: `doc.getIn` and a search of the items of the parent. */
function oracle(doc: ReturnType<typeof parseDocument>, lc: LineCounter) {
  const nodeAt = (path: Path) => {
    try {
      return doc.getIn(path, true) as never as {
        range?: number[];
        type?: string;
      };
    } catch {
      return undefined;
    }
  };
  const lineOf = (offset: number) => lc.linePos(offset).line;
  const loc = (path: Path) => {
    for (let n = path.length; n >= 0; n--) {
      const sub = path.slice(0, n);
      if (n > 0) {
        const parent: unknown =
          n === 1 ? doc.contents : nodeAt(sub.slice(0, -1));
        const last = sub[n - 1];
        if (isMap(parent)) {
          const pair = parent.items.find(
            p => isScalar(p.key) && p.key.value === last
          );
          if (pair?.key && (pair.key as { range?: number[] }).range)
            return lineOf((pair.key as { range: number[] }).range[0]);
        } else if (isSeq(parent) && (parent.items as never[])[last as number]) {
          const item = (parent.items as Array<{ range?: number[] }>)[
            last as number
          ];
          if (item?.range) return lineOf(item.range[0]);
        }
      }
      const node = n === 0 ? doc.contents : nodeAt(sub);
      if ((node as { range?: number[] } | undefined)?.range)
        return lineOf((node as { range: number[] }).range[0]);
    }
    return 1;
  };
  const isLiteral = (path: Path) => {
    const node = nodeAt(path);
    return isScalar(node) && node.type === 'BLOCK_LITERAL';
  };
  return { loc, isLiteral };
}

function open(source: string) {
  const lc = new LineCounter();
  const doc = parseDocument(source, {
    version: '1.2',
    schema: 'core',
    merge: false,
    uniqueKeys: false,
    lineCounter: lc,
    prettyErrors: false,
  });
  return { doc, lc };
}

const SOURCE = `on: push
dup: 1
other: x
dup: 2
1: one
2: two
"3": three-as-string
~: nothing
.nan: not-a-number
.nan: again
-0: zero
anchors: &a
  k: 1
  k: 2
alias: *a
set: !!set
  ? s1
  ? s2
omap: !!omap
  - o1: 1
  - o2: 2
flow: {x: 1, y: [a, {z: 1}], x: 2}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo hi
      - uses: a/b@v1
        with: {ref: x}
  build:
    steps: []
  1:
    steps: [{run: a}]
empty:
seq:
  - &p {a: 1}
  - *p
  - [1, 2]
`;

/** Every path of the document, and for each of them the neighbours that are not there. */
function paths(doc: ReturnType<typeof parseDocument>) {
  const out: Path[] = [];
  const probes: Array<string | number> = [
    'zz',
    'dup',
    'k',
    'x',
    'build',
    'steps',
    'run',
    0,
    1,
    2,
    9,
    '1',
    '0',
    '-1',
    '',
  ];
  const walk = (node: unknown, path: Path, depth: number) => {
    out.push(path);
    for (const probe of probes) out.push([...path, probe]);
    if (depth > 6) return;
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isScalar(pair.key)) {
          const key = pair.key.value as string | number;
          if (typeof key === 'string' || typeof key === 'number')
            walk(pair.value, [...path, key], depth + 1);
        }
      }
    } else if (isSeq(node)) {
      (node.items as unknown[]).forEach((item, i) =>
        walk(item, [...path, i], depth + 1)
      );
    }
  };
  walk(doc.contents, [], 0);
  return out;
}

describe('locator index', () => {
  it('answers like the scan it replaces for every path of a document with odd keys', () => {
    const { doc, lc } = open(SOURCE);
    const want = oracle(doc, lc);
    const got = locator(doc, lc);
    const all = paths(doc);
    expect(all.length).toBeGreaterThan(300);
    const differ: string[] = [];
    for (const path of all) {
      if (got.loc(path) !== want.loc(path))
        differ.push(`loc ${JSON.stringify(path)}`);
      if (got.isLiteral(path) !== want.isLiteral(path))
        differ.push(`isLiteral ${JSON.stringify(path)}`);
    }
    expect(differ).toEqual([]);
  });

  it('gives the line of the first of a repeated key, and finds a number key by its number only', () => {
    const { doc, lc } = open(SOURCE);
    const { loc } = locator(doc, lc);
    expect(loc(['dup'])).toBe(2);
    expect(loc(['jobs', 'build'])).toBe(24);
    expect(loc([1])).toBe(5);
    expect(loc(['1'])).toBe(1);
    expect(loc(['anchors', 'k'])).toBe(13);
  });

  it('never finds a NaN key, and reads a block literal', () => {
    const { doc, lc } = open(SOURCE);
    const { loc, isLiteral } = locator(doc, lc);
    expect(loc([Number.NaN])).toBe(1);
    expect(isLiteral(['jobs', 'build', 'steps', 0, 'run'])).toBe(true);
    expect(isLiteral(['jobs', 'build', 'steps', 1, 'uses'])).toBe(false);
  });

  it('answers false, like the scan, for a path that cannot be walked', () => {
    const { doc, lc } = open(SOURCE);
    const broken = { length: 1 } as never as Path;
    expect(oracle(doc, lc).isLiteral(broken)).toBe(false);
    expect(locator(doc, lc).isLiteral(broken)).toBe(false);
  });

  it('gives the same lines for the oracle on a document of many jobs', () => {
    const jobs = Array.from(
      { length: 300 },
      (_, i) => `  j${i}:\n    runs-on: x\n    steps:\n      - run: a\n`
    ).join('');
    const { doc, lc } = open(`on: push\njobs:\n${jobs}`);
    const want = oracle(doc, lc);
    const got = locator(doc, lc);
    for (let i = 0; i < 300; i += 7) {
      for (const tail of [[], ['runs-on'], ['steps', 0, 'run'], ['nope']]) {
        const path = ['jobs', `j${i}`, ...tail];
        expect(got.loc(path)).toBe(want.loc(path));
      }
    }
  });
});

describe('a file with tens of thousands of jobs', () => {
  const JOBS = 60_000;
  const source = `on: pull_request_target\njobs: {${Array.from(
    { length: JOBS },
    (_, i) => `j${i}: {}`
  ).join(', ')}}\n`;

  it('locates every job within a few seconds of CPU time', () => {
    const { doc, lc } = open(source);
    const { loc } = locator(doc, lc);
    let sum = 0;
    const used = cpuMs(() => {
      for (let i = 0; i < JOBS; i++) sum += loc(['jobs', `j${i}`]);
    });
    expect(sum).toBe(JOBS * 2);
    expect(used).toBeLessThan(2000);
  });

  it('audits it inside the 10 s of the isolated thread', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cvr-locidx-'));
    sandboxes.push(dir);
    const wf = join(dir, '.github/workflows');
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, 'big.yml'), source);
    let result: ReturnType<typeof auditDirectory> | undefined;
    const used = cpuMs(() => {
      result = auditDirectory(wf, { public: false });
    });
    expect(result!.errors).toEqual([]);
    expect(result!.findings).toHaveLength(JOBS);
    expect(used).toBeLessThan(6000);
  }, 60_000);
});

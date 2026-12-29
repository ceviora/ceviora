// The `paths` of a check request on the server (ADR-0033 section 2): what is valid, the names that are stored, merged
// duplicates, and a digest that an older CLI's submission keeps.
import { describe, expect, it } from 'vitest';
import { componentsDigest } from '@/app/lib/supply-chain/check-service';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import { uniqueComponents, type Component } from '@/app/lib/supply-chain/match';
import {
  MAX_ORIGIN_TEXT,
  mergeOrigins,
  originsOfRow,
  withOrigins,
} from '@/app/lib/supply-chain/origins';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const c = (name: string, direct = false, version = '1.0.0'): Component => ({
  ecosystem: 'npm',
  name,
  version,
  direct,
  dev: false,
});
// 0..3 are direct, 4 and 5 are not
const LIST = [
  c('d0', true),
  c('d1', true),
  c('d2', true),
  c('d3', true),
  c('x'),
  c('y'),
];
const located = (paths: unknown, list = LIST) => withOrigins(list, paths);
const stored = (r: { components: Component[] }) =>
  Object.fromEntries(
    r.components
      .filter(p => p.originState !== undefined)
      .map(p => [p.name, [p.originState, ...(p.origins ?? [])]])
  );

describe('a valid paths', () => {
  it('gives each package that is not direct its names, or none when it has no row', () => {
    const r = located({ via: [[4, 0, 2]], more: [] });
    expect(r.dropped).toBe(false);
    expect(stored(r)).toEqual({ x: [1, 'd0', 'd2'], y: [1] });
  });

  it('marks what comes in through more', () => {
    expect(
      stored(
        located({
          via: [
            [4, 0, 1, 2],
            [5, 3],
          ],
          more: [4, 5],
        })
      )
    ).toEqual({ x: [2, 'd0', 'd1', 'd2'], y: [2, 'd3'] });
  });

  it('names two versions of one direct dependency once', () => {
    const list = [c('d', true), c('d', true, '2.0.0'), c('x')];
    expect(stored(located({ via: [[2, 0, 1]], more: [] }, list))).toEqual({
      x: [1, 'd'],
    });
  });
});

describe('anything else is dropped, and the components stay as they were', () => {
  it.each([
    ['null', null],
    ['a string', 'x'],
    ['no more', { via: [] }],
    ['another key', { via: [], more: [], names: ['private-pkg'] }],
    ['a name', { via: [[4, 'private-pkg']], more: [] }],
    ['a row with no origin', { via: [[4]], more: [] }],
    ['four origins', { via: [[4, 0, 1, 2, 3]], more: [] }],
    ['a position outside the list', { via: [[6, 0]], more: [] }],
    ['an origin outside the list', { via: [[4, 6]], more: [] }],
    ['a negative position', { via: [[-1, 0]], more: [] }],
    ['a fraction', { via: [[4, 0.5]], more: [] }],
    ['a row for a direct package', { via: [[1, 0]], more: [] }],
    ['an origin that is not direct', { via: [[4, 5]], more: [] }],
    [
      'a package twice',
      {
        via: [
          [4, 0],
          [4, 1],
        ],
        more: [],
      },
    ],
    [
      'rows out of order',
      {
        via: [
          [5, 0],
          [4, 0],
        ],
        more: [],
      },
    ],
    ['an origin twice', { via: [[4, 0, 0]], more: [] }],
    ['origins out of order', { via: [[4, 1, 0]], more: [] }],
    ['more for a package with no row', { via: [[4, 0]], more: [5] }],
    ['more twice', { via: [[4, 0]], more: [4, 4] }],
    ['more rows than packages', { via: Array(7).fill([4, 0]), more: [] }],
  ])('%s', (_, paths) => {
    const r = located(paths);
    expect(r.dropped).toBe(true);
    expect(r.components).toEqual(LIST);
    // and it never fails the request
    expect(
      CheckRequestSchema.safeParse({
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        components: LIST,
        paths,
      }).success
    ).toBe(true);
  });

  it('is dropped by its size before its elements are read', () => {
    const wrong = Array(600_000).fill('');
    const started = process.threadCpuUsage();
    for (const paths of [
      { via: [], more: wrong },
      { via: [[4, 0]], more: wrong },
      { via: wrong, more: [] },
      { via: [wrong], more: [] },
      { via: [[4, 0], wrong], more: [4] },
    ])
      expect(located(paths).dropped).toBe(true);
    // (each of these took about 0.4 s when the schema read them all)
    expect(cpuMsSince(started)).toBeLessThan(200);
  });

  it('is dropped when its names would take too much room, and not just below that', () => {
    const list = (length: number) => [
      ...['a', 'b', 'c'].map(p => c(p + 'x'.repeat(length - 1), true)),
      ...Array.from({ length: 15_000 }, (_, i) => c(`p${i}`)),
    ];
    const via = Array.from({ length: 15_000 }, (_, i) => [i + 3, 0, 1, 2]);
    const fits = Math.floor(MAX_ORIGIN_TEXT / 45_000);
    const run = (length: number) =>
      withOrigins(list(length), { via, more: [] });
    expect(run(fits).dropped).toBe(false);
    const over = run(fits + 1);
    expect(over.dropped).toBe(true);
    expect(over.components).toEqual(list(fits + 1));
  });

  it('no paths at all is not "dropped"', () => {
    expect(located(undefined)).toEqual({ components: LIST, dropped: false });
  });
});

describe('one package version that is in the request twice', () => {
  const merged = (a: Component, b: Component) => {
    const [one, ...rest] = uniqueComponents([a, b]);
    expect(rest).toEqual([]);
    return [one!.originState ?? 0, ...(one!.origins ?? [])];
  };
  const x = (originState: number, ...origins: string[]) => ({
    ...c('x'),
    originState,
    origins,
  });

  it('comes from what either comes from, in order, three at most', () => {
    expect(merged(x(1, 'b'), x(1, 'a', 'b'))).toEqual([1, 'a', 'b']);
    expect(merged(x(1, 'c', 'd'), x(1, 'a', 'b'))).toEqual([2, 'a', 'b', 'c']);
    expect(merged(x(2, 'a'), x(1, 'a'))).toEqual([2, 'a']);
    expect(merged(x(1, 'a'), x(2, 'a'))).toEqual([2, 'a']);
  });

  it('has none when either is direct, and says nothing when either says nothing', () => {
    expect(merged(x(1, 'a'), c('x', true))).toEqual([0]);
    expect(merged(x(1, 'a'), c('x'))).toEqual([0]);
    expect(merged(c('x'), x(1, 'a'))).toEqual([0]);
    // whatever a direct one holds
    expect(mergeOrigins({ ...x(1, 'a'), direct: true }, x(1, 'b'))).toEqual({
      origins: [],
      originState: 0,
    });
  });

  it('a stored row says it only when it is recorded, and never for a direct one', () => {
    const row = (originState: number, direct = false) =>
      originsOfRow({ direct, origins: ['a'], originState });
    expect(row(1)).toEqual({ via: { names: ['a'], more: false } });
    expect(row(2)).toEqual({ via: { names: ['a'], more: true } });
    for (const none of [row(0), row(3), row(1, true), row(2, true)])
      expect(none).toEqual({});
  });
});

describe('the digest of a set', () => {
  it('is the one it was for a submission with no origins', () => {
    // computed with the code before the origins existed (b474e0b4)
    expect(componentsDigest(LIST)).toBe(
      '383e463ade71d99a699274e061669acdf75a48ff81e19dcef54d6ead39894ff9'
    );
  });

  it('changes with what is recorded, and not with the order of the packages', () => {
    const digest = (paths: unknown) =>
      componentsDigest(located(paths).components);
    const all = [
      componentsDigest(LIST),
      digest({ via: [], more: [] }),
      digest({ via: [[4, 0]], more: [] }),
      digest({ via: [[4, 0]], more: [4] }),
      digest({ via: [[4, 1]], more: [] }),
    ];
    expect(new Set(all).size).toBe(all.length);
    expect(
      componentsDigest(
        [...located({ via: [[4, 0]], more: [] }).components].reverse()
      )
    ).toBe(all[2]);
  });
});

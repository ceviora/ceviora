// @vitest-environment node
/**
 * The plan of one project built from rows read in any order and in pages (ADR-0023 section 5, SEC-9): it must be the
 * plan planMatch gives for the whole set of rows (without the components no advisory names), whatever the order, the
 * page size, the repeated rows and the moments it prunes, and it must not keep more than 2 x the limit + 1 components.
 * The oracle is planMatch + matchComponents + withinFindingsLimit over all the rows, as before SEC-9.
 */
import { describe, expect, it } from 'vitest';
import { PlanAccumulator } from '@/app/lib/supply-chain/match-accumulator';
import {
  advisoryGroups,
  costOf,
  evaluationWeights,
  matchComponents,
  planMatch,
  withinFindingsLimit,
  type AdvisoryRecord,
  type Component,
  type Finding,
} from '@/app/lib/supply-chain/match';
import { matchWithinProjectLimits } from '@/app/lib/supply-chain/rematch';
import { BatchMatcher } from '@/app/lib/supply-chain/rematch-heads';

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const shuffled = <T>(items: readonly T[], rnd: () => number): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

const NAMES = ['a', 'b', 'c', 'd', 'e'];

function randomAdvisories(rnd: () => number): AdvisoryRecord[] {
  const out: AdvisoryRecord[] = [];
  const count = 2 + Math.floor(rnd() * 6);
  for (let i = 0; i < count; i++) {
    const name = NAMES[Math.floor(rnd() * NAMES.length)]!;
    const eco = ['npm', 'pypi', 'foo'][Math.floor(rnd() * 3)]!;
    const kind = Math.floor(rnd() * 4);
    out.push({
      id: `ADV-${i}`,
      isMalicious: rnd() < 0.45,
      withdrawn: rnd() < 0.1 ? new Date(0) : null,
      versions:
        kind === 0
          ? [{ ecosystem: eco, name, version: `1.0.${Math.floor(rnd() * 6)}` }]
          : [],
      ranges:
        kind === 0
          ? []
          : [
              {
                ecosystem: eco,
                name,
                // GIT is a range type neither ecosystem reads; the other type is read by one of them only
                rangeType:
                  kind === 1 ? 'SEMVER' : kind === 2 ? 'ECOSYSTEM' : 'GIT',
                introduced: '0',
                fixed: `1.0.${1 + Math.floor(rnd() * 5)}`,
              },
            ],
    });
  }
  return out;
}

// The spelling of the ecosystem depends on the name only, so two rows of one package version never differ in case
function randomRows(rnd: () => number, n: number): Component[] {
  return Array.from({ length: n }, () => {
    const name = NAMES[Math.floor(rnd() * NAMES.length)]!;
    const eco = ['npm', 'pypi', 'foo'][Math.floor(rnd() * 3)]!;
    const upper = eco === 'npm' && name === 'b';
    return {
      ecosystem: upper ? 'NPM' : eco,
      name,
      version: `1.0.${Math.floor(rnd() * 8)}`,
    };
  });
}

interface Settings {
  limit: number;
  maxFindings: number;
}

function oracle(rows: Component[], advisories: AdvisoryRecord[], s: Settings) {
  const plan = planMatch(rows, advisories, s.limit);
  const groups = advisoryGroups(advisories);
  const found: Finding[] = [
    ...matchComponents(plan.malicious, groups.malicious),
    ...matchComponents(plan.vulnerable, groups.vulnerable),
  ];
  const within = withinFindingsLimit(found, plan.notEvaluated, s.maxFindings);
  const weights = evaluationWeights(advisories);
  return {
    plan,
    weights,
    notEvaluated: within.notEvaluated,
    limit: within.limit,
    findings: within.limit === null ? found : within.findings,
    ecosystem: rows
      .map(r => r.ecosystem.toLowerCase())
      .reduce((a, b) => (b < a ? b : a)),
  };
}

const ids = (cs: readonly Component[]) =>
  cs.map(c => `${c.ecosystem.toLowerCase()}/${c.name}@${c.version}`);

describe('PlanAccumulator against planMatch', () => {
  it('gives the findings, the label and the limit that planMatch gives for 300 random projects (P1)', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = prng(seed);
      const advisories = randomAdvisories(rnd);
      const rows = randomRows(rnd, 1 + Math.floor(rnd() * 60));
      const s = {
        limit: [3, 8, 20, 60][seed % 4]!,
        maxFindings: [2, 5, 1000][seed % 3]!,
      };
      const want = oracle(rows, advisories, s);
      seen.add(want.plan.notEvaluated);

      const wrapped = matchWithinProjectLimits(
        rows.map(r => ({ projectId: 'p', ...r })),
        advisories,
        s
      );
      expect(wrapped.get('p') ?? [], `seed ${seed}`).toEqual(want.findings);

      const acc = new PlanAccumulator(evaluationWeights(advisories), {
        limit: s.limit,
      });
      acc.add(rows);
      const got = acc.finish();
      expect(got.notEvaluated, `seed ${seed}`).toBe(want.plan.notEvaluated);
      expect(got.ecosystem).toBe(want.ecosystem);
      // The plan of planMatch without the components no advisory names
      const costs = want.plan.maliciousCosts;
      expect(ids(got.malicious), `seed ${seed}`).toEqual(
        ids(want.plan.malicious.filter((_, i) => costs[i]! > 0))
      );
      expect(ids(got.vulnerable), `seed ${seed}`).toEqual(
        ids(
          want.plan.vulnerable.filter(
            c => costOf(want.weights.vulnerable, c) > 0
          )
        )
      );
    }
    // The generator reaches every outcome, so the comparison above is not about one case
    expect([...seen].sort()).toEqual(['all', 'none', 'vulnerable']);
  });

  it('matches the batch of projects like the oracle, project by project, and keeps the keys with no findings out', () => {
    const rnd = prng(99);
    const advisories = randomAdvisories(rnd);
    const rows = Array.from({ length: 40 }, (_, p) =>
      randomRows(rnd, 1 + Math.floor(rnd() * 12)).map(r => ({
        projectId: `p${p}`,
        ...r,
      }))
    ).flat();
    const s = { limit: 6, maxFindings: 3 };
    const got = matchWithinProjectLimits(rows, advisories, s);
    for (let p = 0; p < 40; p++) {
      const mine = rows.filter(r => r.projectId === `p${p}`);
      const want = oracle(mine, advisories, s);
      expect(got.get(`p${p}`) ?? []).toEqual(want.findings);
      if (want.findings.length === 0 && want.limit === null)
        expect(got.has(`p${p}`)).toBe(false);
    }
  });
});

/** advisories that give a package the work `cost` against the malicious group (one range each). */
const weighted = (costs: Record<string, number>, vulnerable = 0) => {
  const out: AdvisoryRecord[] = [];
  for (const [name, k] of Object.entries(costs))
    for (let i = 0; i < k; i++)
      out.push({
        id: `M-${name}-${i}`,
        isMalicious: true,
        versions: [],
        ranges: [
          { ecosystem: 'npm', name, rangeType: 'SEMVER', introduced: '0' },
        ],
      });
  for (let i = 0; i < vulnerable; i++)
    out.push({
      id: `V-${i}`,
      isMalicious: false,
      versions: [],
      ranges: [
        { ecosystem: 'npm', name: 'v', rangeType: 'SEMVER', introduced: '0' },
      ],
    });
  return out;
};

const row = (name: string, version: string): Component => ({
  ecosystem: 'npm',
  name,
  version,
});

function feed(
  advisories: AdvisoryRecord[],
  rows: Component[],
  page: number,
  pruneAbove: number,
  limit: number
) {
  const acc = new PlanAccumulator(evaluationWeights(advisories), {
    limit,
    pruneAbove,
  });
  for (let i = 0; i < rows.length; i += page) acc.add(rows.slice(i, i + page));
  return acc.finish();
}

describe('PlanAccumulator does not depend on how the rows are read (P2)', () => {
  const advisories = weighted({ a: 1, b: 2, c: 3, d: 3, e: 5 }, 2);
  const base: Component[] = [];
  for (const n of ['a', 'b', 'c', 'd', 'e', 'v', 'z'])
    for (let i = 0; i < 6; i++) base.push(row(n, `1.0.${i}`));
  const limit = 14;
  const reference = feed(advisories, base, base.length, Infinity, limit);

  it('has a limited malicious plan to compare (a sanity check of the setup)', () => {
    expect(reference.notEvaluated).toBe('all');
    expect(reference.malicious.length).toBeGreaterThan(0);
    expect(reference.malicious.length).toBeLessThan(36);
  });

  it('gives one result for permutations, page sizes, repeats and prune moments', () => {
    const rnd = prng(7);
    for (let round = 0; round < 72; round++) {
      let rows = shuffled(base, rnd);
      // A re-delivery: some rows (pruned or not) come again, later
      rows = [...rows, ...shuffled(base, rnd).slice(0, Math.floor(rnd() * 30))];
      const page = [1, 2, 3, 7, 11, rows.length][round % 6]!;
      const pruneAbove = [0, 1, 3, limit, 2 * limit, Infinity][
        Math.floor(round / 6) % 6
      ]!;
      const got = feed(advisories, rows, page, pruneAbove, limit);
      expect(got, `round ${round}`).toEqual(reference);
    }
  });

  it.each([
    ['cost exactly the limit', { a: 5, b: 5 }, 10, 'none'],
    ['cost one above the limit', { a: 5, b: 6 }, 10, 'all'],
    ['ties are cut in name order', { a: 3, b: 3, c: 3, d: 3 }, 10, 'all'],
    ['the cheapest rows come last', { a: 4, b: 4, c: 4, d: 1 }, 10, 'all'],
  ])('%s', (_label, costs, limitHere, expected) => {
    const adv = weighted(costs);
    const rows = Object.keys(costs).flatMap(n => [row(n, '1.0.0')]);
    const want = planMatch(rows, adv, limitHere);
    expect(want.notEvaluated).toBe(expected);
    for (const order of [rows, [...rows].reverse()])
      for (const pruneAbove of [0, 2, Infinity]) {
        const got = feed(adv, order, 1, pruneAbove, limitHere);
        expect(got.notEvaluated).toBe(expected);
        expect(ids(got.malicious)).toEqual(ids(want.malicious));
      }
  });

  it('sets the vulnerable group out for good once both groups pass the limit, and keeps it for exactly the limit', () => {
    const adv = weighted({ a: 4 }, 3);
    const rows = [row('a', '1.0.0'), row('v', '1.0.0')];
    // malicious 4 + vulnerable 3 = 7
    expect(feed(adv, rows, 1, Infinity, 7).notEvaluated).toBe('none');
    expect(feed(adv, rows, 1, Infinity, 6).notEvaluated).toBe('vulnerable');
    expect(feed(adv, [...rows].reverse(), 1, 0, 6).vulnerable).toEqual([]);
    expect(feed(adv, rows, 1, Infinity, 3).notEvaluated).toBe('all');
  });
});

describe('PlanAccumulator keeps a bounded number of components (P3)', () => {
  it('never holds more than 2 x the limit after a page, however many rows are fed', () => {
    const limit = 50;
    const advisories = weighted({ a: 1, b: 1, c: 2 });
    const acc = new PlanAccumulator(evaluationWeights(advisories), { limit });
    let max = 0;
    const rnd = prng(3);
    for (let page = 0; page < 200; page++) {
      const rows = Array.from({ length: 100 }, (_, i) =>
        row(['a', 'b', 'c'][Math.floor(rnd() * 3)]!, `1.0.${page * 100 + i}`)
      );
      acc.add(rows);
      max = Math.max(max, acc.retained);
    }
    expect(max).toBeLessThanOrEqual(2 * limit);
    const plan = acc.finish();
    expect(plan.notEvaluated).toBe('all');
    expect(plan.malicious.length).toBeLessThanOrEqual(limit);
    // 20 000 distinct versions, 50 work: the cheapest are the cost 1 ones of a and b, the first in order
    expect(plan.malicious.every(c => c.name !== 'c')).toBe(true);
  });
});

describe('PlanAccumulator after a prune (CRO-4)', () => {
  it('does not keep again a component it already left out, however often and from where it is delivered', () => {
    const limit = 50;
    const advisories = weighted({ a: 1, b: 1 });
    const acc = new PlanAccumulator(evaluationWeights(advisories), {
      limit,
      pruneAbove: 2 * limit,
    });
    const all = Array.from({ length: 3000 }, (_, i) =>
      row(i % 2 ? 'a' : 'b', `1.0.${i}`)
    );
    for (let i = 0; i < all.length; i += 7) acc.add(all.slice(i, i + 7));
    const settled = acc.retained;
    expect(settled).toBeLessThanOrEqual(2 * limit);
    // The same rows again from "other sets", in other orders: nothing past the cut is kept again
    const rnd = prng(11);
    for (let pass = 0; pass < 5; pass++)
      for (const r of shuffled(all, rnd)) {
        acc.add([r]);
        expect(acc.retained).toBeLessThanOrEqual(settled);
      }
  });
});

describe('the matching of a limited plan is bounded (TPA-1, SEC-3)', () => {
  it('passes about the findings limit of components to one match and builds about that many findings', () => {
    const maxFindings = 10;
    // 1 000 components of one package, every one matched by one malicious advisory: 500 fit the limit of 500
    const advisories = weighted({ a: 1 });
    advisories[0]!.ranges[0]!.fixed = '9.0.0';
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      projectId: 'p',
      ...row('a', `1.0.${i}`),
    }));
    const runs: Array<[number, number]> = [];
    const result = matchWithinProjectLimits(rows, advisories, {
      limit: 500,
      maxFindings,
      onMatchRun: (components, findings) => runs.push([components, findings]),
    });
    expect(result.get('p')).toHaveLength(maxFindings);
    // The first run is about 2 x the findings limit of work and already passes the limit: no run after it
    expect(runs).toHaveLength(1);
    expect(runs[0]![0]).toBeLessThanOrEqual(3 * maxFindings);
    expect(runs[0]![1]).toBeLessThanOrEqual(3 * maxFindings);
  });
});

describe('the cut of a prune (CRO-5)', () => {
  it('keeps a component that comes after a prune and fits before the first one that was left out', () => {
    const advisories = weighted({ a: 1, b: 2, e: 5 });
    const a0 = row('a', '1.0.0');
    const a1 = row('a', '1.0.1');
    const b0 = row('b', '1.0.0');
    const e0 = row('e', '1.0.0');
    const weights = evaluationWeights(advisories);
    const acc = new PlanAccumulator(weights, { limit: 5, pruneAbove: 0 });
    // 1 + 1 + 5 passes the limit: e0 is the first left out; b0 (2) comes later and fits after a0 and a1
    acc.add([a0, a1, e0]);
    acc.add([b0]);
    const want = planMatch([a0, a1, b0, e0], weights, 5).malicious;
    expect(ids(want)).toEqual(ids([a0, a1, b0]));
    expect(ids(acc.finish().malicious)).toEqual(ids(want));
  });
});

describe('a heavy project whose plan is not limited is still matched in bounded runs (CRO-6)', () => {
  it('matches 1 000 matching components in one run when bounded, and builds about the findings limit', () => {
    const maxFindings = 10;
    const advisories = weighted({ a: 1 });
    const runs: Array<[number, number]> = [];
    const matcher = new BatchMatcher(advisories, {
      maxFindings,
      onMatchRun: (components, findings) => runs.push([components, findings]),
    });
    const acc = matcher.accumulator();
    acc.add(Array.from({ length: 1000 }, (_, i) => row('a', `1.0.${i}`)));
    // 1 000 of work against the default limit of 250 000: the plan is not limited
    matcher.finishAll(new Map([['p', acc]]), true);
    expect(runs).toHaveLength(1);
    expect(runs[0]![0]).toBeLessThanOrEqual(3 * maxFindings);
    expect(runs[0]![1]).toBeLessThanOrEqual(3 * maxFindings);
    expect(matcher.done().get('p')).toHaveLength(maxFindings);
  });
});

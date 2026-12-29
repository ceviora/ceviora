/**
 * The plan of a match from the advisories' weights (CRO-8, SEC-8 of ADR-0032 PR-3): the weights are built once per set
 * of advisories, give the same count as counting each advisory against the components, and plan many component sets
 * (a re-match, per project) in time that grows with the components, not with the projects times the advisory rows.
 */
import { describe, expect, it } from 'vitest';
import {
  ecosystemByKey,
  readsRangeType,
} from '@/app/lib/supply-chain/ecosystems';
import {
  evaluationWeights,
  matchComponents,
  planMatch,
  uniqueComponents,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

/** A small deterministic generator, so a failing case can be replayed. */
const rng = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};

const randomCase = (seed: number) => {
  const r = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)]!;
  const names = ['a', 'b', 'c'];
  const components: Component[] = Array.from(
    { length: 1 + Math.floor(r() * 12) },
    () =>
      r() < 0.5
        ? {
            ecosystem: 'npm',
            name: pick(names),
            version: pick(['1.0.0', '1.0.0-x', '2.0.0']),
          }
        : {
            ecosystem: 'pypi',
            name: pick(names),
            version: pick(['1.0', '1.0+a', '1.0+b', '2.0']),
          }
  );
  const advisories: AdvisoryRecord[] = Array.from(
    { length: Math.floor(r() * 8) },
    (_, i) => ({
      id: `A${i}`,
      isMalicious: r() < 0.4,
      withdrawn: r() < 0.15 ? new Date(0) : null,
      versions: Array.from({ length: Math.floor(r() * 4) }, () => {
        // OSV spells PyPI with capitals: the key is the lower case
        const ecosystem = pick(['npm', 'pypi', 'PyPI']);
        return {
          ecosystem,
          name: pick(names),
          version:
            ecosystem === 'npm'
              ? pick(['1.0.0', '2.0.0'])
              : pick(['1.0', '2.0']),
        };
      }),
      ranges: Array.from({ length: Math.floor(r() * 3) }, () => {
        // OSV spells PyPI with capitals: the key is the lower case
        const ecosystem = pick(['npm', 'pypi', 'PyPI']);
        return {
          ecosystem,
          name: pick(names),
          rangeType: pick(['SEMVER', 'ECOSYSTEM', 'GIT']),
          introduced: '0',
          fixed: null,
        };
      }),
    })
  );
  return { components, advisories };
};

/** The plan's verdict alone. */
const evaluationPlan = (
  components: readonly Component[],
  advisories: Parameters<typeof planMatch>[1],
  max?: number
) => planMatch(components, advisories, max).notEvaluated;

/**
 * The plan counted independently of the weights, advisory by advisory: each distinct listed row against the unique
 * components whose listed names (the registry's rule) contain it, and each range of a type the ecosystem reads against
 * the unique components of its package.
 */
const naivePlan = (
  components: readonly Component[],
  advisories: readonly AdvisoryRecord[],
  max: number
) => {
  const unique = uniqueComponents(components);
  const pkg = (ecosystem: string, name: string) =>
    `${ecosystem.toLowerCase()}\u0000${name}`;
  const count = (a: AdvisoryRecord) => {
    let n = 0;
    const listed = new Set(
      a.versions.map(v => `${pkg(v.ecosystem, v.name)}\u0000${v.version}`)
    );
    for (const k of listed)
      n += unique.filter(c =>
        (
          ecosystemByKey(c.ecosystem.toLowerCase())?.listedNames(c.version) ??
          []
        ).some(l => `${pkg(c.ecosystem, c.name)}\u0000${l}` === k)
      ).length;
    for (const r of a.ranges)
      if (readsRangeType(r.ecosystem, r.rangeType))
        n += unique.filter(
          c => pkg(c.ecosystem, c.name) === pkg(r.ecosystem, r.name)
        ).length;
    return n;
  };
  const live = advisories.filter(a => !a.withdrawn);
  const sum = (group: AdvisoryRecord[]) =>
    group.reduce((n, a) => n + count(a), 0);
  const malicious = sum(live.filter(a => a.isMalicious));
  if (malicious > max) return 'all';
  return malicious + sum(live.filter(a => !a.isMalicious)) > max
    ? 'vulnerable'
    : 'none';
};

describe('the weights of a set of advisories', () => {
  it('give the plan of the advisories, and the same plan as summing the advisories one at a time', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { components, advisories } = randomCase(seed);
      const weights = evaluationWeights(advisories);
      for (const max of [0, 1, 2, 3, 5, 8, 13, 40]) {
        const plan = evaluationPlan(components, advisories, max);
        expect(evaluationPlan(components, weights, max), `seed ${seed}`).toBe(
          plan
        );
        expect(naivePlan(components, advisories, max), `seed ${seed}`).toBe(
          plan
        );
      }
    }
  });

  it('count no more pairs than the matcher can find (a finding is an evaluated pair)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { components, advisories } = randomCase(seed);
      const findings = matchComponents(components, advisories).length;
      if (findings === 0) continue;
      expect(
        evaluationPlan(components, advisories, findings - 1),
        `seed ${seed}`
      ).not.toBe('none');
    }
  });

  it('plan 5 000 projects against 1 000 advisories with many listed versions in well under a second', () => {
    const advisories: AdvisoryRecord[] = Array.from(
      { length: 1_000 },
      (_, i) => ({
        id: `A${i}`,
        isMalicious: i % 10 === 0,
        versions: Array.from({ length: 100 }, (_, j) => ({
          ecosystem: 'pypi',
          name: `p${i % 300}`,
          version: `1.${j}`,
        })),
        ranges: [
          {
            ecosystem: 'pypi',
            name: `p${i % 300}`,
            rangeType: 'ECOSYSTEM',
            introduced: '0',
            fixed: '9.0',
          },
        ],
      })
    );
    const projects = Array.from({ length: 5_000 }, (_, p) =>
      Array.from({ length: 5 }, (_, c) => ({
        ecosystem: 'pypi',
        name: `p${(p + c * 7) % 300}`,
        version: `1.${c}`,
      }))
    );
    const started = process.threadCpuUsage();
    const weights = evaluationWeights(advisories);
    const plans = projects.map(components =>
      evaluationPlan(components, weights)
    );
    expect(cpuMsSince(started)).toBeLessThan(1_000);
    expect(plans.every(plan => plan === 'none')).toBe(true);
  });
});

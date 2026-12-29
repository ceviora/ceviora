/**
 * The first malicious findings of a limited match (SEC-7 of ADR-0032 PR-3): matched in runs that stop once the findings
 * limit is passed, they are the first ones in order of matching every planned component, whatever the order of the
 * inputs, also when one package name and version is in two ecosystems.
 */
import { describe, expect, it } from 'vitest';
import {
  advisoryGroups,
  compareFindings,
  matchComponents,
  matchWithinLimits,
  planMatch,
  withinFindingsLimit,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';

const rng = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};

/** Names and versions that both ecosystems read, so two components can differ in their ecosystem only. */
const randomCase = (seed: number) => {
  const r = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)]!;
  const names = ['a', 'b', 'c', 'd'];
  const versions = ['1.0.0', '1.0.1', '1.2.0', '2.0.0'];
  const components: Component[] = Array.from(
    { length: 1 + Math.floor(r() * 30) },
    () => ({
      ecosystem: pick(['npm', 'pypi']),
      name: pick(names),
      version: pick(versions),
    })
  );
  const advisories: AdvisoryRecord[] = Array.from(
    { length: 1 + Math.floor(r() * 6) },
    (_, i) => ({
      id: `A${i}`,
      isMalicious: r() < 0.7,
      versions: Array.from({ length: Math.floor(r() * 3) }, () => ({
        ecosystem: pick(['npm', 'pypi']),
        name: pick(names),
        version: pick(versions),
      })),
      // One range per ecosystem of the same name: findings that differ in their ecosystem only
      ranges: (() => {
        const name = pick(names);
        return ['npm', 'pypi'].map(ecosystem => ({
          ecosystem,
          name,
          rangeType: ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
          introduced: '0',
          fixed: pick(['1.1.0', '9.0.0']),
        }));
      })(),
    })
  );
  return { components, advisories };
};

describe('the first malicious findings of a limited match', () => {
  it('are the first of matching every planned component, for any order of the inputs', () => {
    let cut = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const { components, advisories } = randomCase(seed);
      for (const limits of [
        { findings: 1, evaluations: 1_000 },
        { findings: 3, evaluations: 1_000 },
        { findings: 3, evaluations: 20 },
        { findings: 7, evaluations: 40 },
      ]) {
        const result = matchWithinLimits(components, advisories, limits);
        const reversed = matchWithinLimits(
          [...components].reverse(),
          [...advisories].reverse(),
          limits
        );
        expect(reversed, `seed ${seed}`).toEqual(result);
        if (result.limit !== 'findings' || result.notEvaluated !== 'all')
          continue;
        cut += 1;
        const plan = planMatch(components, advisories, limits.evaluations);
        const every = matchComponents(
          plan.malicious,
          advisoryGroups(advisories).malicious
        ).sort(compareFindings);
        expect(result.findings, `seed ${seed}`).toEqual(
          every.slice(0, limits.findings)
        );
      }
    }
    // The cases above do reach the cut
    expect(cut).toBeGreaterThan(50);
  });
});

describe('one package name and version in two ecosystems', () => {
  const range = (ecosystem: string) => ({
    ecosystem,
    name: 'a',
    rangeType: ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
    introduced: '0',
    fixed: null,
  });
  const components: Component[] = [
    { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    { ecosystem: 'pypi', name: 'a', version: '1.0.0' },
  ];
  // The npm component is worth 3 evaluations and 2 findings, the PyPI one the first finding in order (A0)
  const advisories: AdvisoryRecord[] = [
    { id: 'A0', isMalicious: true, versions: [], ranges: [range('pypi')] },
    {
      id: 'A1',
      isMalicious: true,
      versions: [],
      ranges: [range('npm'), range('npm')],
    },
    { id: 'A2', isMalicious: true, versions: [], ranges: [range('npm')] },
  ];

  it('ends a run of components between two (name, version), not inside one, so the first finding is kept', () => {
    const result = matchWithinLimits(components, advisories, {
      findings: 1,
      evaluations: 1_000,
    });
    expect(result.findings.map(f => [f.advisoryId, f.ecosystem])).toEqual([
      ['A0', 'pypi'],
    ]);
  });

  it('orders two findings that differ in their ecosystem only, so the cut does not depend on the input order', () => {
    const [npm, pypi] = [
      ...matchComponents(components, [
        {
          id: 'A',
          isMalicious: true,
          versions: [],
          ranges: [range('npm'), range('pypi')],
        },
      ]),
    ].sort((x, y) => (x.ecosystem < y.ecosystem ? -1 : 1));
    expect(compareFindings(npm!, pypi!)).toBeLessThan(0);
    expect(compareFindings(pypi!, npm!)).toBeGreaterThan(0);
    expect(withinFindingsLimit([pypi!, npm!], 'none', 1).findings).toEqual([
      npm,
    ]);
  });
});

describe('the components the malicious advisories are matched against when not all fit', () => {
  const heavy = (n: number): AdvisoryRecord[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `R${i}`,
      isMalicious: true,
      versions: [],
      // A range that no variant is in: work without findings
      ranges: [
        {
          ecosystem: 'pypi',
          name: 'aaa',
          rangeType: 'ECOSYSTEM',
          introduced: '5.0',
          fixed: '5.1',
        },
      ],
    }));

  it('are the cheapest first: heavily named variants earlier in name order cannot push a malicious package out (SEC-11)', () => {
    const variants: Component[] = Array.from({ length: 20_000 }, (_, i) => ({
      ecosystem: 'pypi',
      name: 'aaa',
      version: `1.0+v${i}`,
    }));
    const evil: Component = { ecosystem: 'pypi', name: 'zzz', version: '1.0' };
    const result = matchWithinLimits(
      [...variants, evil],
      [
        ...heavy(13),
        {
          id: 'MAL-zzz',
          isMalicious: true,
          versions: [{ ecosystem: 'pypi', name: 'zzz', version: '1.0' }],
          ranges: [],
        },
      ]
    );
    expect(result.notEvaluated).toBe('all');
    expect(result.limit).toBe('evaluations');
    expect(result.findings.map(f => [f.advisoryId, f.name])).toEqual([
      ['MAL-zzz', 'zzz'],
    ]);
  });

  it('break a tie in cost by (name, version, ecosystem), whatever the input order (CRO-10)', () => {
    const both: Component[] = [
      { ecosystem: 'pypi', name: 'a', version: '1.0.0' },
      { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    ];
    const advisory: AdvisoryRecord = {
      id: 'M',
      isMalicious: true,
      versions: [],
      ranges: ['npm', 'pypi'].map(ecosystem => ({
        ecosystem,
        name: 'a',
        rangeType: ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
        introduced: '0',
        fixed: null,
      })),
    };
    // Each component is worth 1: the limit fits one of the two
    const limits = { findings: 10, evaluations: 1 };
    for (const components of [both, [...both].reverse()]) {
      const plan = planMatch(components, [advisory], 1);
      expect(plan.malicious.map(c => c.ecosystem)).toEqual(['npm']);
      expect(
        matchWithinLimits(components, [advisory], limits).findings.map(
          f => f.ecosystem
        )
      ).toEqual(['npm']);
    }
  });
});

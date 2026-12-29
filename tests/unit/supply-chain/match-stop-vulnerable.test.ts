// @vitest-environment node
/**
 * A match stops building the findings of the vulnerable group once they and the malicious ones pass the findings limit
 * (TPA-14 of ADR-0032 PR-3): the group is left out whole there, so the result is the same as matching it all, and a
 * submission of many variants does not build and sort findings that are dropped.
 */
import { describe, expect, it } from 'vitest';
import {
  advisoryGroups,
  matchComponents,
  matchPlan,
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

const randomCase = (seed: number) => {
  const r = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)]!;
  const versions = ['0.9.0', '1.0.0', '1.0.1', '1.2.0', '2.0.0', '1.0.0-rc.1'];
  const components: Component[] = Array.from(
    { length: 1 + Math.floor(r() * 40) },
    () => ({
      ecosystem: pick(['npm', 'pypi']),
      name: pick(['a', 'b', 'c']),
      version: pick(versions),
    })
  );
  const advisories: AdvisoryRecord[] = Array.from(
    { length: 1 + Math.floor(r() * 8) },
    (_, i) => {
      const ecosystem = pick(['npm', 'pypi']);
      return {
        id: `A${i}`,
        isMalicious: r() < 0.3,
        withdrawn: r() < 0.1 ? new Date(0) : undefined,
        versions:
          r() < 0.5
            ? [
                {
                  ecosystem,
                  name: pick(['a', 'b', 'c']),
                  version: pick(versions),
                },
              ]
            : [],
        ranges: [
          {
            ecosystem,
            name: pick(['a', 'b', 'c']),
            rangeType: ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
            introduced: pick(['0', '1.0.0', 'not-a-version']),
            fixed: pick([null, '1.0.1', '2.0.0', 'x']),
          },
        ],
      } as AdvisoryRecord;
    }
  );
  return { components, advisories };
};

/** The result without the early stop: every finding of the plan, then the limit. */
const oracle = (
  components: Component[],
  advisories: AdvisoryRecord[],
  limits: { findings: number; evaluations: number }
) => {
  const plan = planMatch(components, advisories, limits.evaluations);
  const groups = advisoryGroups(advisories);
  return withinFindingsLimit(
    [
      ...matchComponents(plan.malicious, groups.malicious),
      ...matchComponents(plan.vulnerable, groups.vulnerable),
    ],
    plan.notEvaluated,
    limits.findings
  );
};

describe('the vulnerable group past the findings limit', () => {
  it('gives the same result as matching it all, for any findings limit', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { components, advisories } = randomCase(seed);
      for (const findings of [0, 1, 2, 5, 20, 1000]) {
        const limits = { findings, evaluations: 1000 };
        expect(
          matchWithinLimits(components, advisories, limits),
          `seed ${seed}, limit ${findings}`
        ).toEqual(oracle(components, advisories, limits));
      }
    }
  });

  it('is not built past the limit', () => {
    const components: Component[] = Array.from({ length: 2_000 }, (_, i) => ({
      ecosystem: 'npm',
      name: 'p',
      version: `1.0.0-v${i}`,
    }));
    const advisories: AdvisoryRecord[] = Array.from({ length: 12 }, (_, i) => ({
      id: `GHSA-${i}`,
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'p',
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: '9.0.0',
        },
      ],
    }));
    const plan = planMatch(components, advisories, 1_000_000);
    expect(plan.notEvaluated).toBe('none');
    // Without the stop: 24 000 findings; with it, one past the limit at most
    expect(
      matchPlan(plan, advisoryGroups(advisories), 100).length
    ).toBeLessThanOrEqual(101);
    expect(
      matchWithinLimits(components, advisories, {
        findings: 100,
        evaluations: 1_000_000,
      })
    ).toEqual({ findings: [], notEvaluated: 'vulnerable', limit: 'findings' });
  });

  it('stops a match only above stopAbove, and keeps every finding below it', () => {
    const components: Component[] = Array.from({ length: 50 }, (_, i) => ({
      ecosystem: 'npm',
      name: 'p',
      version: `1.0.${i}`,
    }));
    const advisory: AdvisoryRecord = {
      id: 'GHSA-x',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'p',
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: null,
        },
      ],
    };
    expect(matchComponents(components, [advisory], 50)).toHaveLength(50);
    expect(matchComponents(components, [advisory], 10)).toHaveLength(11);
  });

  it('stops after the listed rows of an advisory too, not only inside its ranges (CRO-1)', () => {
    // PyPI variants of one public version: an advisory that lists 1.0 names every one of them
    const components: Component[] = Array.from({ length: 2_000 }, (_, i) => ({
      ecosystem: 'pypi',
      name: 'p',
      version: `1.0+v${i}`,
    }));
    const advisories: AdvisoryRecord[] = Array.from({ length: 12 }, (_, i) => ({
      id: `PYSEC-${i}`,
      isMalicious: false,
      versions: [{ ecosystem: 'pypi', name: 'p', version: '1.0' }],
      ranges: [],
    }));
    const plan = planMatch(components, advisories, 1_000_000);
    expect(plan.notEvaluated).toBe('none');
    // The first advisory names all 2 000; without the stop after it, all 12 would be built (24 000)
    expect(
      matchPlan(plan, advisoryGroups(advisories), 100).length
    ).toBeLessThanOrEqual(2_000);
  });

  it('goes on past a range it does not read: the later ranges and advisories are matched (CRO-4)', () => {
    const range = (rangeType: string) => ({
      ecosystem: 'npm',
      name: 'a',
      rangeType,
      introduced: '0',
      fixed: '2.0.0',
    });
    const advisories: AdvisoryRecord[] = [
      {
        id: 'A',
        isMalicious: false,
        versions: [],
        ranges: [range('GIT'), range('SEMVER')],
      },
      { id: 'B', isMalicious: false, versions: [], ranges: [range('SEMVER')] },
    ];
    const components: Component[] = [
      { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    ];
    expect(
      matchComponents(components, advisories, 10).map(f => f.advisoryId)
    ).toEqual(['A', 'B']);
  });
});

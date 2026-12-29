/**
 * The limits of one match (ADR-0023 section 7, SEC-4 of ADR-0032 PR-3): the work is counted before matching, the
 * malicious advisories are evaluated first, a group that does not fit is left out whole, and the result depends only on
 * the set of inputs. The shapes are the ones that held the event loop for seconds without the limits.
 */
import { describe, expect, it } from 'vitest';
import {
  MATCH_LIMITS,
  MAX_MATCH_EVALUATIONS,
  planMatch,
  matchComponents,
  matchWithinLimits,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';
import {
  CheckResponseSchema,
  CONTRACT_VERSION,
  MAX_FINDINGS,
} from '@/app/lib/supply-chain/contract';
import {
  MAX_FINDINGS as CLI_MAX_FINDINGS,
  isConclusiveVerdict,
} from '../../../cli/lib/findings.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const variants = (
  ecosystem: 'npm' | 'pypi',
  n: number,
  name = 'pkg'
): Component[] =>
  Array.from({ length: n }, (_, i) => ({
    ecosystem,
    name,
    version: ecosystem === 'npm' ? `1.0.0-l${i}` : `1.0+l${i}`,
  }));

const rangeAdvisory = (
  id: string,
  ecosystem: 'npm' | 'pypi',
  opts: {
    malicious?: boolean;
    ranges?: number;
    introduced?: string;
    fixed?: string;
    withdrawn?: boolean;
  } = {}
): AdvisoryRecord => ({
  id,
  isMalicious: opts.malicious ?? false,
  withdrawn: opts.withdrawn ? new Date(0) : null,
  versions: [],
  ranges: Array.from({ length: opts.ranges ?? 1 }, () => ({
    ecosystem,
    name: 'pkg',
    rangeType: ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
    introduced: opts.introduced ?? '0',
    fixed: opts.fixed ?? null,
  })),
});

const many = (
  n: number,
  make: (i: number) => AdvisoryRecord
): AdvisoryRecord[] => Array.from({ length: n }, (_, i) => make(i));

const timed = <T>(f: () => T): [T, number] => {
  const started = process.threadCpuUsage();
  const value = f();
  return [value, cpuMsSince(started)];
};

/** The plan's verdict alone. */
const evaluationPlan = (
  components: readonly Component[],
  advisories: readonly AdvisoryRecord[],
  max?: number
) => planMatch(components, advisories, max).notEvaluated;

describe('the shapes that held the event loop (SEC-4)', () => {
  it.each([
    [
      'PyPI out of range, 200 advisories x 3 ranges',
      () =>
        many(200, i =>
          rangeAdvisory(`P${i}`, 'pypi', {
            ranges: 3,
            introduced: '5.0',
            fixed: '6.0',
          })
        ),
      'pypi' as const,
      'vulnerable',
    ],
    [
      'PyPI out of range, 430 advisories x 5 ranges',
      () =>
        many(430, i =>
          rangeAdvisory(`P${i}`, 'pypi', {
            ranges: 5,
            introduced: '5.0',
            fixed: '6.0',
          })
        ),
      'pypi' as const,
      'vulnerable',
    ],
    [
      'npm prereleases out of range, 100 advisories x 3 ranges',
      () =>
        many(100, i =>
          rangeAdvisory(`N${i}`, 'npm', {
            ranges: 3,
            introduced: '5.0.0',
            fixed: '6.0.0',
          })
        ),
      'npm' as const,
      'vulnerable',
    ],
  ])(
    '%s: left out in well under a second',
    (_name, advisories, ecosystem, notEvaluated) => {
      const records = advisories();
      const [result, elapsed] = timed(() =>
        matchWithinLimits(variants(ecosystem, 20_000), records)
      );
      expect(result).toEqual({
        findings: [],
        notEvaluated,
        limit: 'evaluations',
      });
      expect(elapsed).toBeLessThan(1_000);
    }
  );

  it('PyPI in range, 200 malicious advisories: the first malicious findings in well under a second (SEC-7)', () => {
    const records = many(200, i =>
      rangeAdvisory(`M${i}`, 'pypi', { malicious: true })
    );
    const components = variants('pypi', 20_000);
    const [result, elapsed] = timed(() =>
      matchWithinLimits(components, records)
    );
    expect(elapsed).toBeLessThan(1_000);
    expect(result.notEvaluated).toBe('all');
    expect(result.limit).toBe('findings');
    expect(result.findings).toHaveLength(MAX_FINDINGS);
    expect(result.findings.every(f => f.isMalicious)).toBe(true);
    // The same first findings as matching every component and keeping the first ones in order
    const first = [...components]
      .map(c => c.version)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, Math.ceil(MAX_FINDINGS / 200));
    expect(new Set(result.findings.map(f => f.version))).toEqual(
      new Set(first)
    );
  });
});

describe('the evaluation limit', () => {
  const limits = { findings: MAX_FINDINGS, evaluations: 10 };

  it('evaluates at the limit and leaves the group out one past it; withdrawn advisories are not counted', () => {
    const at = many(10, i => rangeAdvisory(`V${i}`, 'npm', { fixed: '9.0.0' }));
    const components = variants('npm', 1);
    expect(matchWithinLimits(components, at, limits)).toMatchObject({
      notEvaluated: 'none',
      limit: null,
    });
    expect(matchWithinLimits(components, at, limits).findings).toHaveLength(10);

    const past = [...at, rangeAdvisory('V10', 'npm', { fixed: '9.0.0' })];
    expect(matchWithinLimits(components, past, limits)).toEqual({
      findings: [],
      notEvaluated: 'vulnerable',
      limit: 'evaluations',
    });

    const withdrawn = [
      ...at,
      rangeAdvisory('W', 'npm', { fixed: '9.0.0', withdrawn: true }),
    ];
    expect(evaluationPlan(components, withdrawn, 10)).toBe('none');
  });

  it('counts a repeated listed row once, and a range of a type the ecosystem does not read not at all', () => {
    const listed: AdvisoryRecord = {
      id: 'L',
      isMalicious: true,
      versions: Array.from({ length: 50 }, () => ({
        ecosystem: 'pypi',
        name: 'pkg',
        version: '1.0',
      })),
      ranges: [
        {
          ecosystem: 'pypi',
          name: 'pkg',
          rangeType: 'SEMVER',
          introduced: '0',
        },
      ],
    };
    // 5 local builds of 1.0, named once by the listed row: 5 evaluations
    expect(evaluationPlan(variants('pypi', 5), [listed], 5)).toBe('none');
    expect(evaluationPlan(variants('pypi', 6), [listed], 5)).toBe('all');
  });

  it('evaluates the malicious advisories first: they stay when the vulnerable ones do not fit', () => {
    const components = variants('npm', 1);
    const advisories = [
      rangeAdvisory('M', 'npm', { malicious: true, fixed: '9.0.0' }),
      ...many(10, i => rangeAdvisory(`V${i}`, 'npm', { fixed: '9.0.0' })),
    ];
    const result = matchWithinLimits(components, advisories, limits);
    expect(result.notEvaluated).toBe('vulnerable');
    expect(result.limit).toBe('evaluations');
    expect(result.findings.map(f => f.advisoryId)).toEqual(['M']);
  });
});

describe('the findings limit', () => {
  const vulnerableOf = (n: number) =>
    matchWithinLimits(variants('npm', n), [
      rangeAdvisory('V', 'npm', { fixed: '9.0.0' }),
    ]);

  it(`returns ${MAX_FINDINGS} findings whole, and leaves the group out at one more`, () => {
    expect(vulnerableOf(MAX_FINDINGS).findings).toHaveLength(MAX_FINDINGS);
    expect(vulnerableOf(MAX_FINDINGS + 1)).toEqual({
      findings: [],
      notEvaluated: 'vulnerable',
      limit: 'findings',
    });
  });

  it('keeps every malicious finding when the vulnerable ones do not fit, and none when the malicious ones do not', () => {
    const one = [
      rangeAdvisory('M', 'npm', { malicious: true, fixed: '1.0.0-l1' }),
      rangeAdvisory('V', 'npm', { fixed: '9.0.0' }),
    ];
    const mixed = matchWithinLimits(variants('npm', MAX_FINDINGS), one);
    expect(mixed.notEvaluated).toBe('vulnerable');
    expect(mixed.limit).toBe('findings');
    expect(mixed.findings.map(f => [f.advisoryId, f.version])).toEqual([
      ['M', '1.0.0-l0'],
    ]);

    // Past the limit the malicious findings are cut, never dropped: the first ones in order (SEC-7)
    const all = variants('npm', MAX_FINDINGS + 1);
    const advisory = rangeAdvisory('M', 'npm', {
      malicious: true,
      fixed: '9.0.0',
    });
    const malicious = matchWithinLimits(all, [advisory]);
    expect(malicious.notEvaluated).toBe('all');
    expect(malicious.limit).toBe('findings');
    expect(malicious.findings).toEqual(
      matchComponents(all, [advisory]).slice(0, MAX_FINDINGS)
    );
  });
});

describe('determinism', () => {
  const reversed = <T>(list: readonly T[]) => [...list].reverse();

  it.each([
    ['within the limits', 10, 3],
    ['at the limit', 5, 2],
    ['past the limit', 6, 2],
  ])(
    'gives the same result for any order of the inputs (%s)',
    (_name, n, nAdvisories) => {
      const limits = { findings: MAX_FINDINGS, evaluations: 10 };
      const components = variants('pypi', n);
      const advisories = many(nAdvisories, i =>
        rangeAdvisory(`A${i}`, 'pypi', { malicious: i === 0, fixed: '9.0' })
      );
      expect(
        matchWithinLimits(reversed(components), reversed(advisories), limits)
      ).toEqual(matchWithinLimits(components, advisories, limits));
    }
  );
});

describe('the limits and the contract', () => {
  it('uses the CLI findings limit, and the response refuses more findings', () => {
    expect(MAX_FINDINGS).toBe(CLI_MAX_FINDINGS);
    expect(MATCH_LIMITS).toEqual({
      findings: MAX_FINDINGS,
      evaluations: MAX_MATCH_EVALUATIONS,
    });
    const finding = matchComponents(variants('npm', 1), [
      rangeAdvisory('V', 'npm', { fixed: '9.0.0' }),
    ])[0]!;
    const response = (n: number) => ({
      contractVersion: CONTRACT_VERSION,
      status: 'vulnerable',
      fail: false,
      malicious: 0,
      vulnerable: n,
      unknown: 0,
      syncId: null,
      dataSyncedAt: null,
      remediation: [],
      findings: Array.from({ length: n }, () => finding),
    });
    expect(CheckResponseSchema.safeParse(response(MAX_FINDINGS)).success).toBe(
      true
    );
    expect(
      CheckResponseSchema.safeParse(response(MAX_FINDINGS + 1)).success
    ).toBe(false);
  });

  it('answers a limited match in a shape the pinned CLI reads as not conclusive', () => {
    expect(
      isConclusiveVerdict({
        contractVersion: CONTRACT_VERSION,
        status: 'unknown',
        fail: true,
        findings: [],
      })
    ).toBe(false);
  });
});

describe('a malicious package among many variants (SEC-7)', () => {
  const flood = (n: number) => variants('npm', n, 'pkg');
  const evil: Component = { ecosystem: 'npm', name: 'evil', version: '1.0.0' };
  const advisories = [
    // 13 malicious ranges of pkg that no variant is in: 13 x 20 000 = 260 000 evaluations, past the limit
    ...many(13, i =>
      rangeAdvisory(`R${i}`, 'npm', {
        malicious: true,
        introduced: '5.0.0',
        fixed: '6.0.0',
      })
    ),
    {
      id: 'MAL-evil',
      isMalicious: true,
      versions: [{ ecosystem: 'npm', name: 'evil', version: '1.0.0' }],
      ranges: [],
    },
  ];

  it('is still found: the malicious advisories are matched against the first components that fit, not left out', () => {
    const result = matchWithinLimits([...flood(20_000), evil], advisories);
    expect(result.notEvaluated).toBe('all');
    expect(result.limit).toBe('evaluations');
    expect(result.findings.map(f => [f.advisoryId, f.name])).toEqual([
      ['MAL-evil', 'evil'],
    ]);
  });

  it('evaluates, among components of equal cost, the first in (name, version, ecosystem) order that fit', () => {
    const limits = { findings: MAX_FINDINGS, evaluations: 10 };
    const components = variants('npm', 20);
    const advisory = rangeAdvisory('M', 'npm', {
      malicious: true,
      fixed: '9.0.0',
    });
    const result = matchWithinLimits(
      [...components].reverse(),
      [advisory],
      limits
    );
    expect(result.notEvaluated).toBe('all');
    expect(result.findings.map(f => f.version)).toEqual(
      components
        .map(c => c.version)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, 10)
    );
  });
});

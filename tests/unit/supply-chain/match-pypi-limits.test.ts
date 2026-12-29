/**
 * The first audit of ADR-0032 PR-3, without a database: listed versions are looked up, not paired with every component
 * (SEC-1), the registry decides which listed versions name an installed one (TDA-3), a listed `1.0` does not name an
 * installed `1.0.0` (SEC-2, ADR-0032 section 3), an ecosystem the registry does not know reads nothing (TDA-1), the App
 * path names the refusal (TPA-1).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  matchComponents,
  normalizeComponents,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';
import {
  ECOSYSTEMS,
  lockfileEcosystem,
} from '@/app/lib/supply-chain/ecosystems';
import {
  EcosystemMismatchError,
  loadCandidateAdvisories,
} from '@/app/lib/supply-chain/check-service';
import { errorKind, isTransient } from '@/app/lib/github-app/error-kind';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const pypi = (version: string, name = 'torch'): Component => ({
  ecosystem: 'pypi',
  name,
  version,
});

const advisory = (
  versions: AdvisoryRecord['versions'],
  ranges: AdvisoryRecord['ranges'] = []
): AdvisoryRecord => ({ id: 'MAL-1', isMalicious: true, versions, ranges });

describe('listed versions are looked up (SEC-1)', () => {
  it('matches 20 000 local builds against 20 000 copies of one listed row in well under a second', () => {
    const builds = Array.from({ length: 20_000 }, (_, i) => pypi(`1.0+l${i}`));
    // The rows a query without DISTINCT returned: one per build that looked up the public part
    const rows = builds.map(() => ({
      ecosystem: 'pypi',
      name: 'torch',
      version: '1.0',
    }));
    const started = process.threadCpuUsage();
    const findings = matchComponents(builds, [advisory(rows)]);
    const elapsed = cpuMsSince(started);
    expect(findings).toHaveLength(20_000);
    expect(new Set(findings.map(f => f.reason))).toEqual(
      new Set(['listed-version'])
    );
    // Pairing every row with every build is 4e8 steps (minutes); the lookup is 4e4
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe('the listed versions that name an installed version (TDA-3)', () => {
  it.each([
    ['npm', '1.0.0-beta.1+build', ['1.0.0-beta.1+build']],
    ['pypi', '1.0', ['1.0']],
    ['pypi', '1.0+cu118', ['1.0+cu118', '1.0']],
    ['pypi', '1!2.0.post1+ubuntu.1', ['1!2.0.post1+ubuntu.1', '1!2.0.post1']],
  ] as const)('%s %s', (key, version, expected) => {
    expect(ECOSYSTEMS[key].listedNames(version)).toEqual(expected);
  });

  it('names a local build by its own local label and the public part, not by another label', () => {
    const named = (listed: string) =>
      matchComponents(
        [pypi('1.0+cu118')],
        [advisory([{ ecosystem: 'pypi', name: 'torch', version: listed }])]
      ).length;
    expect(named('1.0+cu118')).toBe(1);
    expect(named('1.0')).toBe(1);
    expect(named('1.0+cu117')).toBe(0);
  });
});

describe('trailing zeros of a listed version (SEC-2, ADR-0032 section 3)', () => {
  it('does not take a listed 1.0 for an installed 1.0.0 (the text is compared), while a range compares them equal', () => {
    const listed = advisory([
      { ecosystem: 'pypi', name: 'torch', version: '1.0' },
    ]);
    expect(matchComponents([pypi('1.0.0')], [listed])).toEqual([]);

    const range = advisory(
      [],
      [
        {
          ecosystem: 'pypi',
          name: 'torch',
          rangeType: 'ECOSYSTEM',
          introduced: '1.0',
          fixed: '1.0.1',
        },
      ]
    );
    expect(matchComponents([pypi('1.0.0')], [range])).toEqual([
      expect.objectContaining({ version: '1.0.0', reason: 'ecosystem-range' }),
    ]);
  });
});

describe('an ecosystem the registry does not know (TDA-1)', () => {
  const cargo: Component = {
    ecosystem: 'cargo',
    name: 'Serde',
    version: '1.0',
  };

  it('keeps the component as sent', () => {
    expect(normalizeComponents([cargo])).toEqual([cargo]);
  });

  it('matches neither a listed version nor a range, as the candidate query reads no row for it (TDA-9)', () => {
    const record = advisory(
      [{ ecosystem: 'cargo', name: 'Serde', version: '1.0' }],
      [
        {
          ecosystem: 'cargo',
          name: 'Serde',
          rangeType: 'SEMVER',
          introduced: '0',
        },
      ]
    );
    expect(matchComponents([cargo], [record])).toEqual([]);
    expect(matchComponents([{ ...cargo, version: '2.0' }], [record])).toEqual(
      []
    );
  });

  it('reads no candidate rows, without a query', async () => {
    const queryRaw = vi.fn();
    const db = { $queryRaw: queryRaw } as never;
    await expect(loadCandidateAdvisories(db, [cargo])).resolves.toEqual([]);
    await expect(loadCandidateAdvisories(db, [])).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

describe('a ref whose head is of another ecosystem (TPA-1)', () => {
  it('is a fixed, permanent error kind on the App path', () => {
    expect(errorKind(new EcosystemMismatchError())).toBe('ecosystem-mismatch');
    expect(isTransient(new EcosystemMismatchError())).toBe(false);
  });
});

describe('the ecosystem of a stored lockfile kind (TDA-10)', () => {
  it.each([
    ['pnpm-lock', 'npm'],
    ['package-lock', 'npm'],
    ['uv-lock', 'pypi'],
    ['poetry-lock', 'pypi'],
    ['bun-lock', undefined],
    ['', undefined],
    ['constructor', undefined],
  ])('%s -> %s', (kind, ecosystem) => {
    expect(lockfileEcosystem(kind)).toBe(ecosystem);
  });
});

// @vitest-environment node
/**
 * Matching per ecosystem (ADR-0032 section 3, decision 01a24da6): PyPI's ECOSYSTEM ranges in PEP 440 order, its listed
 * versions as PEP 440's `==`, the reason `ecosystem-range`, and the remediation of a PyPI project. npm keeps SEMVER
 * ranges and never answers `ecosystem-range`.
 */
import { describe, expect, it } from 'vitest';
import {
  COMPROMISED_REMEDIATION,
  PYPI_COMPROMISED_REMEDIATION,
  buildVerdict,
  isEvaluable,
  matchComponents,
  type AdvisoryRecord,
  type AffectedRange,
} from '@/app/lib/supply-chain/match';
import { normalizeComponents } from '@/app/lib/supply-chain/match';

const pypi = (name: string, version: string) => ({
  ecosystem: 'pypi',
  name,
  version,
});

const advisory = (
  id: string,
  over: Partial<AdvisoryRecord> = {}
): AdvisoryRecord => ({
  id,
  isMalicious: false,
  summary: null,
  versions: [],
  ranges: [],
  ...over,
});

const range = (over: Partial<AffectedRange>): AffectedRange => ({
  ecosystem: 'pypi',
  name: 'requests',
  rangeType: 'ECOSYSTEM',
  introduced: '0',
  ...over,
});

const hits = (version: string, r: Partial<AffectedRange>) =>
  matchComponents(
    [pypi('requests', version)],
    [advisory('PYSEC-1', { ranges: [range(r)] })]
  );

describe('a PyPI ECOSYSTEM range in PEP 440 order', () => {
  it.each([
    // [installed, range, affected]
    ['2.30.0', { introduced: '2.0', fixed: '2.31.0' }, true],
    ['2.31.0', { introduced: '2.0', fixed: '2.31.0' }, false],
    ['2.31.0rc1', { introduced: '2.0', fixed: '2.31.0' }, true],
    ['2.31.0.post1', { introduced: '2.0', fixed: '2.31.0' }, false],
    ['1.9', { introduced: '2.0', fixed: '2.31.0' }, false],
    ['2.0', { introduced: '2.0', lastAffected: '2.5' }, true],
    ['2.5', { introduced: '2.0', lastAffected: '2.5' }, true],
    ['2.5.1', { introduced: '2.0', lastAffected: '2.5' }, false],
    ['10.0', { introduced: '9.0' }, true],
    ['1!1.0', { introduced: '0', fixed: '2.0' }, false],
  ] as const)('%s in %j: %s', (version, r, affected) => {
    const found = hits(version, r);
    expect(found).toHaveLength(affected ? 1 : 0);
    if (affected) expect(found[0]!.reason).toBe('ecosystem-range');
  });

  it('holds every version, an unknown one too, for introduced 0 alone (a malicious package)', () => {
    expect(hits('not a version', {})).toHaveLength(1);
    expect(hits('1.0', {})).toHaveLength(1);
  });

  it('cannot prove a version out of range against a bound that does not parse, or a fixed with a local label', () => {
    expect(hits('3.0', { introduced: '1.0', fixed: 'later' })).toHaveLength(1);
    expect(
      hits('3.0', { introduced: '1.0', lastAffected: 'x y' })
    ).toHaveLength(1);
    expect(hits('2.0', { introduced: '1.0', fixed: '2.0+cu118' })).toHaveLength(
      1
    );
    expect(hits('0.5', { introduced: 'early', fixed: '2.0' })).toHaveLength(1);
  });

  it('compares the public version of an installed local version', () => {
    expect(hits('2.0+cu118', { introduced: '1.0', fixed: '2.0' })).toHaveLength(
      0
    );
    expect(hits('1.9+cu118', { introduced: '1.0', fixed: '2.0' })).toHaveLength(
      1
    );
    expect(
      hits('2.0+cu118', { introduced: '1.0', lastAffected: '2.0' })
    ).toHaveLength(1);
  });

  it('does not evaluate an unknown version against a bounded range', () => {
    expect(hits('not a version', { introduced: '1.0', fixed: '2.0' })).toEqual(
      []
    );
  });

  it('reads an open range (a limit the sync does not store) as affected from introduced on', () => {
    expect(hits('99.0', { introduced: '1.0' })).toHaveLength(1);
  });

  it('ignores a SEMVER range of PyPI and an ECOSYSTEM range of npm', () => {
    expect(hits('1.0', { rangeType: 'SEMVER' })).toEqual([]);
    expect(
      matchComponents(
        [{ ecosystem: 'npm', name: 'a', version: '1.0.0' }],
        [
          advisory('X', {
            ranges: [range({ ecosystem: 'npm', name: 'a' })],
          }),
        ]
      )
    ).toEqual([]);
  });
});

describe('a PyPI listed version', () => {
  const listed = (version: string) =>
    advisory('PYSEC-2', {
      versions: [{ ecosystem: 'pypi', name: 'requests', version }],
    });
  const match = (installed: string, version: string) =>
    matchComponents([pypi('requests', installed)], [listed(version)]);

  it('names the installed version exactly, or its public part when the listed one has no local label', () => {
    expect(match('1.0', '1.0')[0]?.reason).toBe('listed-version');
    expect(match('1.0+cu118', '1.0')).toHaveLength(1);
    expect(match('1.0+cu118', '1.0+cu118')).toHaveLength(1);
    expect(match('1.0', '1.0+cu118')).toEqual([]);
    expect(match('1.0+cu121', '1.0+cu118')).toEqual([]);
    expect(match('1.0.1', '1.0')).toEqual([]);
  });

  it('wins over a range for the reported reason', () => {
    const both = advisory('PYSEC-3', {
      versions: [{ ecosystem: 'pypi', name: 'requests', version: '1.0' }],
      ranges: [range({})],
    });
    expect(
      matchComponents([pypi('requests', '1.0')], [both]).map(f => f.reason)
    ).toEqual(['listed-version']);
  });
});

describe('npm is unchanged', () => {
  it('answers semver-range for a SEMVER range and never ecosystem-range', () => {
    const found = matchComponents(
      [{ ecosystem: 'npm', name: 'a', version: '1.0.0' }],
      [
        advisory('X', {
          ranges: [range({ ecosystem: 'npm', name: 'a', rangeType: 'SEMVER' })],
        }),
      ]
    );
    expect(found.map(f => f.reason)).toEqual(['semver-range']);
  });

  it('matches a listed version exactly (no public-part rule)', () => {
    expect(
      matchComponents(
        [{ ecosystem: 'npm', name: 'a', version: '1.0.0+build' }],
        [
          advisory('X', {
            versions: [{ ecosystem: 'npm', name: 'a', version: '1.0.0' }],
          }),
        ]
      )
    ).toEqual([]);
  });
});

describe('which versions are evaluable', () => {
  it.each([
    ['npm', '1.2.3', true],
    ['npm', '1.2', false],
    ['pypi', '1.2', true],
    ['pypi', '1.0rc1', true],
    ['pypi', '1.0-rc1', false], // not the stored form: the boundary would have stored 1.0rc1
    ['pypi', 'not a version', false],
    ['cargo', '1.0.0', false],
  ] as const)('%s %s: %s', (ecosystem, version, evaluable) => {
    expect(isEvaluable(version, ecosystem)).toBe(evaluable);
  });
});

describe('the remediation of a compromised verdict', () => {
  const malicious = [
    {
      advisoryId: 'MAL-1',
      isMalicious: true,
      summary: null,
      aliases: [],
      ecosystem: 'pypi',
      name: 'x',
      version: '1.0',
      direct: true,
      dev: false,
      reason: 'listed-version' as const,
    },
  ];
  const options = {
    syncId: 's',
    dataSyncedAt: new Date('2026-12-07T00:00:00Z'),
    now: new Date('2026-12-07T00:10:00Z'),
    staleAfterMs: 2 * 60 * 60 * 1000,
  };

  it('is the PyPI one for a PyPI request, and npm when no ecosystem is given', () => {
    expect(
      buildVerdict(malicious, { ...options, ecosystem: 'pypi' }).remediation
    ).toEqual([...PYPI_COMPROMISED_REMEDIATION]);
    expect(buildVerdict(malicious, options).remediation).toEqual([
      ...COMPROMISED_REMEDIATION,
    ]);
    expect(PYPI_COMPROMISED_REMEDIATION.join(' ')).not.toMatch(/npm/i);
  });
});

describe('the components as the boundary stores them', () => {
  it('normalizes PyPI names and versions, and leaves npm as sent', () => {
    expect(
      normalizeComponents([
        pypi('Foo_Bar', '1.0-RC1'),
        pypi('foo.bar', 'not a version'),
        { ecosystem: 'npm', name: 'Left-Pad', version: 'v1.0.0' },
      ])
    ).toEqual([
      pypi('foo-bar', '1.0rc1'),
      pypi('foo-bar', 'not a version'),
      { ecosystem: 'npm', name: 'Left-Pad', version: 'v1.0.0' },
    ]);
  });
});

// @vitest-environment node
/**
 * Matching crates.io components (ADR-0032 section 7): SEMVER ranges with the reason `semver-range`, listed versions with
 * build metadata, an unparsable version or bound, and the remediation of a crate (no npm tokens).
 */
import { describe, expect, it } from 'vitest';
import {
  COMPROMISED_REMEDIATION,
  CRATES_COMPROMISED_REMEDIATION,
  PYPI_COMPROMISED_REMEDIATION,
  buildVerdict,
  isEvaluable,
  matchComponents,
  normalizeComponents,
  type AdvisoryRecord,
  type AffectedRange,
} from '@/app/lib/supply-chain/match';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';
import { GHSA_ECOSYSTEM_RANGE } from '../../fixtures/supply-chain/osv-crates-io-records';

const crate = (name: string, version: string) => ({
  ecosystem: 'crates.io',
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
  ecosystem: 'crates.io',
  name: 'tokio',
  rangeType: 'SEMVER',
  introduced: '0',
  ...over,
});
const hits = (version: string, r: Partial<AffectedRange>) =>
  matchComponents(
    [crate('tokio', version)],
    [advisory('RUSTSEC-1', { ranges: [range(r)] })]
  );

describe('a crates.io SEMVER range', () => {
  it.each([
    ['1.2.0', { introduced: '1.0.0', fixed: '1.2.1' }, true],
    ['1.2.1', { introduced: '1.0.0', fixed: '1.2.1' }, false],
    ['0.9.0', { introduced: '1.0.0', fixed: '1.2.1' }, false],
    ['1.0.0-rc.1', { introduced: '1.0.0', fixed: '1.2.1' }, false],
    ['1.2.1-rc.1', { introduced: '1.0.0', fixed: '1.2.1' }, true],
    ['2.1.1', { introduced: '0', lastAffected: '2.1.1' }, true],
    ['2.1.2', { introduced: '0', lastAffected: '2.1.1' }, false],
    ['0.0.1', { introduced: '0.0.0-0' }, true],
    ['0.0.0-alpha', { introduced: '0.0.0-0' }, true],
    ['99.0.0', { introduced: '1.0.0' }, true],
  ] as const)('%s in %j: %s', (version, r, affected) => {
    const found = hits(version, r);
    expect(found).toHaveLength(affected ? 1 : 0);
    if (affected) expect(found[0]!.reason).toBe('semver-range');
  });

  it('ignores build metadata of the installed version', () => {
    expect(
      hits('1.2.1+build', { introduced: '1.0.0', fixed: '1.2.1' })
    ).toEqual([]);
    expect(
      hits('1.2.0+build', { introduced: '1.0.0', fixed: '1.2.1' })
    ).toHaveLength(1);
  });

  it('does not evaluate an unparsable version against any range (introduced 0 alone too): it is counted as unknown', () => {
    expect(
      hits('not.a.version', { introduced: '1.0.0', fixed: '2.0.0' })
    ).toEqual([]);
    expect(hits('not.a.version', { introduced: '0' })).toEqual([]);
    expect(isEvaluable('not.a.version', 'crates.io')).toBe(false);
    expect(isEvaluable('1.2.3', 'crates.io')).toBe(true);
    expect(isEvaluable('1.2', 'crates.io')).toBe(false);
    expect(isEvaluable('x', 'crates.io')).toBe(false);
  });

  it('cannot prove a version out of range against a bound that does not parse', () => {
    expect(hits('3.0.0', { introduced: '1.0.0', fixed: 'later' })).toHaveLength(
      1
    );
  });

  it.each([
    [
      '1.0.0',
      'a fixed the sync could not read as semver (1.x): the version counts as affected',
    ],
    ['9.9.9', 'whatever the version is'],
  ])('%s with an unreadable fixed: %s', version => {
    const result = normalizeOsvRecord(
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'crates.io', name: 'tokio' },
            ranges: [
              {
                type: 'ECOSYSTEM',
                events: [{ introduced: '0' }, { fixed: '1.x' }],
              },
            ],
          },
        ],
      },
      ECOSYSTEMS['crates.io']
    );
    if (!result.ok) throw new Error(result.reason);
    const adv = advisory('GHSA-aaaa-bbbb-cccc', {
      ranges: result.value.ranges as AffectedRange[],
    });
    expect(matchComponents([crate('tokio', version)], [adv])).toHaveLength(1);
  });

  it('an event with two bounds (fixed 5.0.0 and last_affected 1) is unreadable: 2.5.0 and 4.9.9 are affected', () => {
    const result = normalizeOsvRecord(
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'crates.io', name: 'tokio' },
            ranges: [
              {
                type: 'ECOSYSTEM',
                events: [
                  { introduced: '0' },
                  { fixed: '5.0.0', last_affected: '1' },
                ],
              },
            ],
          },
        ],
      },
      ECOSYSTEMS['crates.io']
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.value.unreadRanges).toBe(1);
    const adv = advisory('GHSA-aaaa-bbbb-cccc', {
      ranges: result.value.ranges as AffectedRange[],
    });
    for (const version of ['2.5.0', '4.9.9'])
      expect(matchComponents([crate('tokio', version)], [adv])).toHaveLength(1);
  });

  it('a last_affected of 1.2 covers 1.2.5 and not 1.3.0', () => {
    const result = normalizeOsvRecord(
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'crates.io', name: 'tokio' },
            ranges: [
              {
                type: 'ECOSYSTEM',
                events: [{ introduced: '0' }, { last_affected: '1.2' }],
              },
            ],
          },
        ],
      },
      ECOSYSTEMS['crates.io']
    );
    if (!result.ok) throw new Error(result.reason);
    const adv = advisory('GHSA-aaaa-bbbb-cccc', {
      ranges: result.value.ranges as AffectedRange[],
    });
    const found = (v: string) => matchComponents([crate('tokio', v)], [adv]);
    expect(found('1.2.0')).toHaveLength(1);
    expect(found('1.2.5')).toHaveLength(1);
    expect(found('1.3.0')).toEqual([]);
    expect(found('1.3.0-rc.1')).toEqual([]);
  });

  it('does not read a range typed ECOSYSTEM (the sync never stores one for this key)', () => {
    expect(hits('1.0.0', { rangeType: 'ECOSYSTEM' })).toEqual([]);
  });

  it('reads the range the sync made of a real GHSA ECOSYSTEM range: russh introduced 0, fixed 0.65 (GHSA-vp5q-ff62-jwqv)', () => {
    const result = normalizeOsvRecord(
      GHSA_ECOSYSTEM_RANGE,
      ECOSYSTEMS['crates.io']
    );
    if (!result.ok) throw new Error(result.reason);
    const stored = result.value.ranges.map(r => ({
      ...r,
      rangeType: r.rangeType,
    })) as AffectedRange[];
    const adv = advisory('GHSA-vp5q-ff62-jwqv', { ranges: stored });
    const found = (version: string) =>
      matchComponents([crate('russh', version)], [adv]);
    expect(found('0.44.0')).toHaveLength(1);
    expect(found('0.44.0')[0]!.reason).toBe('semver-range');
    expect(found('0.64.9')).toHaveLength(1);
    expect(found('0.65.0')).toEqual([]);
    expect(found('1.0.0')).toEqual([]);
  });

  it('ignores a range of another ecosystem with the same name', () => {
    expect(hits('1.0.0', { ecosystem: 'npm' })).toEqual([]);
  });
});

describe('listed crates.io versions', () => {
  const listed = (names: string[], installed: string) =>
    matchComponents(
      [crate('evil', installed)],
      [
        advisory('MAL-1', {
          isMalicious: true,
          versions: names.map(version => ({
            ecosystem: 'crates.io',
            name: 'evil',
            version,
          })),
        }),
      ]
    );

  it('names the installed version, and the bare version of a build-metadata one', () => {
    expect(listed(['99.99.5'], '99.99.5')).toHaveLength(1);
    expect(listed(['99.99.5'], '99.99.5+local')).toHaveLength(1);
    expect(listed(['99.99.5+a'], '99.99.5+a')).toHaveLength(1);
    expect(listed(['99.99.5+a'], '99.99.5+b')).toEqual([]);
    expect(listed(['99.99.5'], '99.99.6')).toEqual([]);
  });
});

describe('the names of the components', () => {
  it('stores serde_json and serde-json under one name, in the form the sync stores', () => {
    const names = normalizeComponents([
      crate('Serde_Json', '1.0.1'),
      crate('serde-json', '1.0.1'),
    ]).map(c => c.name);
    expect(names).toEqual(['serde-json', 'serde-json']);
  });

  it('finds a record stored under the normalized name from either spelling', () => {
    const adv = advisory('RUSTSEC-2', {
      ranges: [
        range({
          name: 'parse-duration',
          introduced: '0',
          lastAffected: '2.1.1',
        }),
      ],
    });
    for (const name of ['parse_duration', 'Parse-Duration'])
      expect(
        matchComponents(normalizeComponents([crate(name, '2.0.0')]), [adv])
      ).toHaveLength(1);
  });
});

describe('the remediation of a compromised crate', () => {
  const verdict = (ecosystem: 'npm' | 'pypi' | 'crates.io') =>
    buildVerdict(
      matchComponents(
        [{ ecosystem, name: 'evil', version: '1.0.0' }],
        [
          advisory('MAL-1', {
            isMalicious: true,
            versions: [{ ecosystem, name: 'evil', version: '1.0.0' }],
          }),
        ]
      ),
      {
        dataSyncedAt: new Date('2026-12-21T00:00:00Z'),
        now: new Date('2026-12-21T01:00:00Z'),
        staleAfterMs: 3_600_000 * 24,
        ecosystem,
      }
    );

  it('is the crates text, and never talks about npm tokens or npm ci', () => {
    const v = verdict('crates.io');
    expect(v.status).toBe('compromised');
    expect(v.remediation).toEqual([...CRATES_COMPROMISED_REMEDIATION]);
    const text = v.remediation.join('\n');
    expect(text).toContain('crates.io API tokens');
    expect(text).not.toMatch(/npm|pypi/i);
  });

  it('leaves the npm and PyPI texts as they were', () => {
    expect(verdict('npm').remediation).toEqual([...COMPROMISED_REMEDIATION]);
    expect(verdict('pypi').remediation).toEqual([
      ...PYPI_COMPROMISED_REMEDIATION,
    ]);
  });
});

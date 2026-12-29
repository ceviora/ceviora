// @vitest-environment node
/**
 * The pure parts of syncing more than one ecosystem (ADR-0032): what the registry stores, which ecosystems
 * OSV_SYNC_ECOSYSTEMS switches on, how a record is reduced for PyPI, that npm stores exactly what it stored before, and
 * that an unknown ecosystem is never counted as npm.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OSV_SYNC_ECOSYSTEMS,
  ECOSYSTEMS,
  osvSyncEcosystems,
  readOsvSyncEcosystems,
} from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';
import { resyncCatchUpNote } from '@/app/lib/supply-chain/rollout';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('what the registry stores', () => {
  it('npm stores names and versions as they are (ADR-0032 section 2 (c))', () => {
    for (const v of [
      '1.0.0',
      'v1.0.0',
      '=1.0.0',
      '1.0.0-RC.1',
      'not a version',
    ])
      expect(ECOSYSTEMS.npm.storedVersion(v)).toBe(v);
    expect(ECOSYSTEMS.npm.storedName('@Scope/Pkg_Name')).toBe(
      '@Scope/Pkg_Name'
    );
  });

  it('PyPI stores the PEP 503 name and the canonical PEP 440 version, or the text it cannot normalize', () => {
    expect(ECOSYSTEMS.pypi.storedName('Zope.Interface')).toBe('zope-interface');
    expect(ECOSYSTEMS.pypi.storedVersion('V1.0')).toBe('1.0');
    expect(ECOSYSTEMS.pypi.storedVersion('1.0.0RC1')).toBe('1.0.0rc1');
    expect(ECOSYSTEMS.pypi.storedVersion('0')).toBe('0');
    expect(ECOSYSTEMS.pypi.storedVersion('not-a-version!')).toBe(
      'not-a-version!'
    );
  });
});

describe('OSV_SYNC_ECOSYSTEMS', () => {
  it.each([
    [undefined, ['npm'], 0],
    ['', ['npm'], 0],
    ['  ', ['npm'], 0],
    ['npm', ['npm'], 0],
    ['pypi', ['pypi'], 0],
    ['npm,pypi', ['npm', 'pypi'], 0],
    [' pypi , npm ,pypi ', ['pypi', 'npm'], 0],
    ['npm,PyPI', ['npm'], 1],
    ['npm,rubygems,../npm', ['npm'], 2],
    ['rubygems', ['npm'], 1],
    [',,', ['npm'], 0],
  ] as const)('%j -> %j (%i unknown)', (raw, keys, unknown) => {
    const env = raw === undefined ? {} : { OSV_SYNC_ECOSYSTEMS: raw };
    expect(readOsvSyncEcosystems(env)).toEqual({ keys, unknown });
    expect(osvSyncEcosystems(env)).toEqual(keys);
  });

  it('defaults to npm', () => {
    expect(DEFAULT_OSV_SYNC_ECOSYSTEMS).toEqual(['npm']);
  });
});

const pypiRecord = {
  id: 'PYSEC-2026-1',
  modified: '2026-12-01T00:00:00Z',
  affected: [
    {
      package: { ecosystem: 'PyPI', name: 'Some_Package.Name' },
      ranges: [
        {
          type: 'ECOSYSTEM',
          events: [
            { fixed: '1.0.0rc2' },
            { introduced: '1.0.0RC1' },
            { introduced: '0.9' },
            { fixed: '0.9.post1' },
          ],
        },
      ],
      versions: ['V1.0.0RC1', '0.9', '0.9.0', 'weird version'],
    },
    {
      package: { ecosystem: 'npm', name: 'other' },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }],
      versions: ['1.0.0'],
    },
  ],
};

describe('a PyPI record for the sync', () => {
  it('keeps the PyPI packages under the key pypi with normalized names and versions, ranges in PEP 440 order', () => {
    const result = normalizeOsvRecord(pypiRecord, ECOSYSTEMS.pypi);
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.value.ranges).toEqual([
      {
        ecosystem: 'pypi',
        name: 'some-package-name',
        rangeType: 'ECOSYSTEM',
        introduced: '0.9',
        fixed: '0.9.post1',
        lastAffected: null,
      },
      {
        ecosystem: 'pypi',
        name: 'some-package-name',
        rangeType: 'ECOSYSTEM',
        introduced: '1.0.0rc1',
        fixed: '1.0.0rc2',
        lastAffected: null,
      },
    ]);
    expect(result.value.versions).toEqual([
      { ecosystem: 'pypi', name: 'some-package-name', version: '1.0.0rc1' },
      { ecosystem: 'pypi', name: 'some-package-name', version: '0.9' },
      { ecosystem: 'pypi', name: 'some-package-name', version: '0.9.0' },
      {
        ecosystem: 'pypi',
        name: 'some-package-name',
        version: 'weird version',
      },
    ]);
  });

  it('keeps the OSV order of a PyPI range when one event is not a PEP 440 version', () => {
    const result = normalizeOsvRecord(
      {
        id: 'PYSEC-2026-2',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'PyPI', name: 'p' },
            ranges: [
              {
                type: 'ECOSYSTEM',
                events: [{ introduced: '2.0' }, { fixed: 'abc!' }],
              },
            ],
          },
        ],
      },
      ECOSYSTEMS.pypi
    );
    if (result.ok === false) throw new Error(result.reason);
    expect(result.value.ranges).toEqual([
      {
        ecosystem: 'pypi',
        name: 'p',
        rangeType: 'ECOSYSTEM',
        introduced: '2.0',
        fixed: 'abc!',
        lastAffected: null,
      },
    ]);
  });
});

describe('npm through the registry stores what it stored before', () => {
  it.each([
    [
      'versions and a range',
      {
        id: 'MAL-2026-1',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'npm', name: '@Scope/Pkg' },
            ranges: [
              {
                type: 'SEMVER',
                events: [{ introduced: '1.0.0' }, { fixed: 'v1.2.0' }],
              },
            ],
            versions: ['1.0.0', 'v1.0.1', '=1.0.2'],
          },
          {
            package: { ecosystem: 'PyPI', name: 'p' },
            versions: ['1.0'],
          },
        ],
      },
    ],
    [
      'unsorted events with prereleases',
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'npm', name: 'x' },
            ranges: [
              {
                type: 'SEMVER',
                events: [
                  { fixed: '2.0.0-rc.1' },
                  { introduced: '1.0.0' },
                  { introduced: '0' },
                  { fixed: '0.5.0' },
                ],
              },
            ],
          },
        ],
      },
    ],
  ])('%s', (_name, record) => {
    expect(normalizeOsvRecord(record, ECOSYSTEMS.npm)).toEqual(
      normalizeOsvRecord(record, 'npm')
    );
  });
});

describe('a PyPI record with a range of another type', () => {
  it('keeps a GIT range of a PyPI package as written, in the OSV order', () => {
    const result = normalizeOsvRecord(
      {
        id: 'PYSEC-2026-3',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'PyPI', name: 'p' },
            ranges: [
              {
                type: 'GIT',
                repo: 'https://example.com/r',
                events: [{ introduced: 'ABCDEF1' }, { fixed: '1C1' }],
              },
            ],
          },
        ],
      },
      ECOSYSTEMS.pypi
    );
    if (result.ok === false) throw new Error(result.reason);
    expect(result.value.ranges).toEqual([
      {
        ecosystem: 'pypi',
        name: 'p',
        rangeType: 'GIT',
        introduced: 'ABCDEF1',
        fixed: '1C1',
        lastAffected: null,
      },
    ]);
  });

  it('stores the canonical PEP 440 form only while it fits the version column', () => {
    expect(ECOSYSTEMS.pypi.storedVersion('1c1')).toBe('1rc1');
    const long = '1' + '.0'.repeat(125) + '-r5';
    expect(long.length).toBe(254);
    expect(ECOSYSTEMS.pypi.storedVersion(long)).toBe(long);
  });
});

describe('resync --ecosystem', () => {
  it('tells the runs a resync takes and that the CI checks of that ecosystem go stale meanwhile', () => {
    expect(resyncCatchUpNote(235_000)).toMatch(/^about 10 run\(s\)/);
    expect(resyncCatchUpNote(0)).toMatch(/^about 1 run\(s\)/);
    expect(resyncCatchUpNote(25_001)).toMatch(/^about 2 run\(s\)/);
    expect(resyncCatchUpNote(1)).toContain('stale');
  });
});

describe('a record with very many range pairs', () => {
  it('keeps every pair of one package (500,000 pairs: more than the stack allows as arguments, and allowed by the schema)', () => {
    // A range holds at most 10,000 events, each `introduced` opens a pair: 50 ranges of 10,000 (the 2 MiB fetch limit is another file's guard, not the schema's)
    const events = Array.from({ length: 10_000 }, () => ({ introduced: '0' }));
    const ranges = Array.from({ length: 50 }, () => ({
      type: 'SEMVER',
      events,
    }));
    const result = normalizeOsvRecord(
      {
        id: 'MAL-2026-9',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'npm', name: 'p' },
            ranges,
          },
        ],
      },
      ECOSYSTEMS.npm
    );
    if (result.ok === false) throw new Error(result.reason);
    expect(result.value.ranges).toHaveLength(500_000);
  });
});

// @vitest-environment node
/**
 * Real crates.io OSV records (tests/fixtures/supply-chain/osv-crates-io-records.ts) read by the sync's normalizer
 * (ADR-0032 section 7): RustSec's `0.0.0-0`, GHSA's `introduced 0` with `last_affected`, a malicious record that only
 * lists versions, and a name that is not a crate.
 */
import { describe, expect, it } from 'vitest';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';
import {
  GHSA_ECOSYSTEM_RANGE,
  GHSA_FIXED,
  GHSA_LAST_AFFECTED,
  GHSA_NOT_A_CRATE,
  MAL_ALL_VERSIONS,
  MAL_VERSION_LIST_ONLY,
  RUSTSEC_ALL_VERSIONS,
  RUSTSEC_NOTICE_PATCHED,
  RUSTSEC_UNMAINTAINED,
  RUSTSEC_UNMAINTAINED_FIXED,
  RUSTSEC_UNSOUND,
} from '../../fixtures/supply-chain/osv-crates-io-records';

const normalize = (record: unknown) => {
  const result = normalizeOsvRecord(record, ECOSYSTEMS['crates.io']);
  if (result.ok === false) throw new Error(result.reason);
  return result.value;
};

describe('a crates.io OSV record', () => {
  it('stores RustSec 0.0.0-0 as an open SEMVER range under the key crates.io', () => {
    const v = normalize(RUSTSEC_ALL_VERSIONS);
    expect(v.ranges).toEqual([
      {
        ecosystem: 'crates.io',
        name: 'tempdir',
        rangeType: 'SEMVER',
        introduced: '0.0.0-0',
        fixed: null,
        lastAffected: null,
      },
    ]);
    expect(v.advisory.isMalicious).toBe(false);
  });

  it('stores introduced 0 with fixed, and with last_affected, and the name as crates.io spells it', () => {
    expect(normalize(GHSA_FIXED).ranges).toEqual([
      expect.objectContaining({
        name: 'zeroize-derive',
        introduced: '0',
        fixed: '1.1.1',
        lastAffected: null,
      }),
    ]);
    expect(normalize(GHSA_LAST_AFFECTED).ranges).toEqual([
      expect.objectContaining({
        name: 'parse-duration',
        introduced: '0',
        fixed: null,
        lastAffected: '2.1.1',
      }),
    ]);
  });

  it('stores the versions of a record that has no range, and marks MAL records malicious', () => {
    const v = normalize(MAL_VERSION_LIST_ONLY);
    expect(v.ranges).toEqual([]);
    expect(v.versions).toEqual([
      { ecosystem: 'crates.io', name: 'proton-pfff', version: '99.99.5' },
    ]);
    expect(v.advisory.isMalicious).toBe(true);
    expect(normalize(MAL_ALL_VERSIONS).ranges).toHaveLength(1);
  });

  it('leaves out a name that is not a crate and counts it', () => {
    const v = normalize(GHSA_NOT_A_CRATE);
    expect(v.ranges).toEqual([]);
    expect(v.versions).toEqual([]);
    expect(v.unmatchableNames).toBe(1);
    expect(v.oversizedNames).toBe(0);
  });

  it('keeps the crates of a record and drops only the non-crate beside them', () => {
    const v = normalize({
      ...GHSA_FIXED,
      affected: [...GHSA_FIXED.affected, ...GHSA_NOT_A_CRATE.affected],
    });
    expect(v.ranges.map(r => r.name)).toEqual(['zeroize-derive']);
    expect(v.unmatchableNames).toBe(1);
  });

  it('stores an ECOSYSTEM range of GHSA as the SEMVER range it is, bounds padded to X.Y.0 (GHSA-vp5q-ff62-jwqv)', () => {
    const v = normalize(GHSA_ECOSYSTEM_RANGE);
    expect(v.ranges).toEqual([
      {
        ecosystem: 'crates.io',
        name: 'russh',
        rangeType: 'SEMVER',
        introduced: '0',
        fixed: '0.65.0',
        lastAffected: null,
      },
    ]);
    expect(v.unreadRanges).toBe(0);
  });

  it.each([
    ['0', '5', '5.0.0'],
    ['1.2', '2', '2.0.0'],
    ['0.1.0', '0.2.0-rc.1', '0.2.0-rc.1'],
  ])(
    'pads the bounds %s and %s of an ECOSYSTEM range (fixed %s)',
    (introduced, fixed, stored) => {
      const v = normalize({
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'crates.io', name: 'x' },
            ranges: [
              { type: 'ECOSYSTEM', events: [{ introduced }, { fixed }] },
            ],
          },
        ],
      });
      expect(v.ranges.map(r => [r.rangeType, r.fixed])).toEqual([
        ['SEMVER', stored],
      ]);
    }
  );

  it.each(['1.x', '>=1.0', 'v1.0', '1.2.3.4', '01.0'])(
    'stores an ECOSYSTEM range with the bound %j as SEMVER with the bounds unchanged and counts it',
    bound => {
      const v = normalize({
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'crates.io', name: 'x' },
            ranges: [
              {
                type: 'ECOSYSTEM',
                events: [{ introduced: '0' }, { fixed: bound }],
              },
            ],
          },
        ],
      });
      expect(v.ranges.map(r => [r.rangeType, r.introduced, r.fixed])).toEqual([
        ['SEMVER', '0', bound],
      ]);
      expect(v.unreadRanges).toBe(1);
    }
  );

  it('turns a partial last_affected into the fixed just past it', () => {
    const v = normalize({
      id: 'GHSA-aaaa-bbbb-cccc',
      modified: '2026-12-01T00:00:00Z',
      affected: [
        {
          package: { ecosystem: 'crates.io', name: 'x' },
          ranges: [
            {
              type: 'ECOSYSTEM',
              events: [{ introduced: '0' }, { last_affected: '1.2' }],
            },
          ],
        },
      ],
    });
    expect(v.ranges.map(r => [r.rangeType, r.fixed, r.lastAffected])).toEqual([
      ['SEMVER', '1.3.0-0', null],
    ]);
  });

  it('counts a name with a Kelvin sign as unmatchable instead of storing it as key', () => {
    const v = normalize({
      ...RUSTSEC_UNSOUND,
      affected: [
        {
          ...RUSTSEC_UNSOUND.affected[0],
          package: { ecosystem: 'crates.io', name: '\u212Aey' },
        },
      ],
    });
    expect(v.ranges).toEqual([]);
    expect(v.unmatchableNames).toBe(1);
  });

  it('keeps a notice entry that has a fixed version, and an open one is still left out (RUSTSEC-2026-0591)', () => {
    const patched = normalize(RUSTSEC_NOTICE_PATCHED);
    expect(patched.ranges.map(r => [r.name, r.introduced, r.fixed])).toEqual([
      ['secmem-proc', '0.0.0-0', '0.3.9'],
    ]);
    expect(patched.informationalEntries).toBe(0);

    const open = normalize({
      ...RUSTSEC_NOTICE_PATCHED,
      affected: [
        {
          ...RUSTSEC_NOTICE_PATCHED.affected[0],
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0.0.0-0' }] }],
        },
      ],
    });
    expect(open.ranges).toEqual([]);
    expect(open.informationalEntries).toBe(1);
  });

  it('leaves out an unmaintained entry whatever it says: a fixed release (RUSTSEC-2025-0010), listed versions, a last_affected, nothing at all', () => {
    const base = RUSTSEC_UNMAINTAINED.affected[0]!;
    const entries = [
      RUSTSEC_UNMAINTAINED_FIXED.affected[0]!,
      { ...base, versions: ['1.0.0'] },
      {
        ...base,
        ranges: [
          {
            type: 'SEMVER',
            events: [{ introduced: '0.0.0-0' }, { last_affected: '1.0.0' }],
          },
        ],
      },
      { ...base, ranges: undefined, versions: undefined },
    ];
    for (const entry of entries) {
      const v = normalize({ ...RUSTSEC_UNMAINTAINED, affected: [entry] });
      expect(v.ranges).toEqual([]);
      expect(v.versions).toEqual([]);
      expect(v.informationalEntries).toBe(1);
    }
  });

  it('keeps a notice entry that lists versions', () => {
    const v = normalize({
      ...RUSTSEC_NOTICE_PATCHED,
      affected: [
        {
          package: RUSTSEC_NOTICE_PATCHED.affected[0]!.package,
          versions: ['1.0.0'],
          database_specific: { informational: 'notice' },
        },
      ],
    });
    expect(v.versions).toHaveLength(1);
    expect(v.informationalEntries).toBe(0);
  });

  it('does not convert an event that carries two bounds: it is stored unread, as SEMVER with the events as written', () => {
    const v = normalize({
      id: 'GHSA-aaaa-bbbb-cccc',
      modified: '2026-12-01T00:00:00Z',
      affected: [
        {
          package: { ecosystem: 'crates.io', name: 'x' },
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
    });
    expect(v.unreadRanges).toBe(1);
    expect(v.ranges.every(r => r.rangeType === 'SEMVER')).toBe(true);
    expect(v.ranges.map(r => r.fixed)).not.toContain('2.0.0-0');
  });

  it('orders out-of-order events with a converted fixed before the introduced of the same version', () => {
    const v = normalize({
      id: 'GHSA-aaaa-bbbb-cccc',
      modified: '2026-12-01T00:00:00Z',
      affected: [
        {
          package: { ecosystem: 'crates.io', name: 'x' },
          ranges: [
            {
              type: 'ECOSYSTEM',
              events: [
                { introduced: '1.3.0' },
                { fixed: '1.4.0' },
                { introduced: '0' },
                { last_affected: '1.2' },
              ],
            },
          ],
        },
      ],
    });
    expect(v.unreadRanges).toBe(0);
    expect(v.ranges.map(r => [r.introduced, r.fixed, r.lastAffected])).toEqual([
      ['0', '1.3.0-0', null],
      ['1.3.0', '1.4.0', null],
    ]);
  });

  it('creates no row for an unmaintained RustSec entry and counts it; an unsound one is kept', () => {
    const paste = normalize(RUSTSEC_UNMAINTAINED);
    expect(paste.ranges).toEqual([]);
    expect(paste.versions).toEqual([]);
    expect(paste.informationalEntries).toBe(1);

    const atty = normalize(RUSTSEC_UNSOUND);
    expect(atty.ranges.map(r => r.name)).toEqual(['atty']);
    expect(atty.informationalEntries).toBe(0);
  });

  it('leaves out an open notice entry too, and keeps an entry of the same record that has none', () => {
    const v = normalize({
      ...RUSTSEC_UNSOUND,
      affected: [
        {
          ...RUSTSEC_UNMAINTAINED.affected[0],
          database_specific: { informational: 'notice' },
        },
        ...RUSTSEC_UNSOUND.affected,
      ],
    });
    expect(v.ranges.map(r => r.name)).toEqual(['atty']);
    expect(v.informationalEntries).toBe(1);
  });

  it('leaves other ecosystems alone: npm keeps an entry whose informational is unmaintained', () => {
    const result = normalizeOsvRecord(
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        modified: '2026-12-01T00:00:00Z',
        affected: [
          {
            package: { ecosystem: 'npm', name: 'x' },
            versions: ['1.0.0'],
            database_specific: { informational: 'unmaintained' },
          },
        ],
      },
      ECOSYSTEMS.npm
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.value.versions).toHaveLength(1);
    expect(result.value.informationalEntries).toBe(0);
  });
});

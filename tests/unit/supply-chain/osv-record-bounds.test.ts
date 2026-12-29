// @vitest-environment node
/**
 * The order and closing of the events of one range (osv-record.ts): '0' is before every prerelease of 0.0.0, and an
 * event with two closing bounds closes nothing (the range stays open), for SEMVER ranges (npm, crates.io) and for the
 * ECOSYSTEM ranges of crates.io the sync converts.
 */
import { describe, expect, it } from 'vitest';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import {
  matchComponents,
  type AffectedRange,
} from '@/app/lib/supply-chain/match';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';

type Case = { label: string; ecosystem: 'npm' | 'crates.io'; type: string };
const CASES: Case[] = [
  { label: 'npm SEMVER', ecosystem: 'npm', type: 'SEMVER' },
  { label: 'crates.io SEMVER', ecosystem: 'crates.io', type: 'SEMVER' },
  { label: 'crates.io ECOSYSTEM', ecosystem: 'crates.io', type: 'ECOSYSTEM' },
];

const rangesOf = (c: Case, events: object[]) => {
  const result = normalizeOsvRecord(
    {
      id: 'GHSA-aaaa-bbbb-cccc',
      modified: '2026-12-01T00:00:00Z',
      affected: [
        {
          package: { ecosystem: c.ecosystem, name: 'pkg' },
          ranges: [{ type: c.type, events }],
        },
      ],
    },
    c.ecosystem === 'npm' ? 'npm' : ECOSYSTEMS['crates.io']
  );
  if (!result.ok) throw new Error(result.reason);
  return result.value.ranges;
};

const affected = (c: Case, events: object[], version: string) =>
  matchComponents(
    [{ ecosystem: c.ecosystem, name: 'pkg', version }],
    [
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        isMalicious: false,
        summary: null,
        versions: [],
        ranges: rangesOf(c, events) as AffectedRange[],
      },
    ]
  ).length === 1;

describe.each(CASES)('$label', c => {
  it("sorts '0' before a prerelease of 0.0.0: introduced 0, fixed 0.0.0-alpha.1 is a closed range", () => {
    const events = [{ introduced: '0' }, { fixed: '0.0.0-alpha.1' }];
    expect(
      rangesOf(c, events).map(r => [r.introduced, r.fixed, r.lastAffected])
    ).toEqual([['0', '0.0.0-alpha.1', null]]);
    expect(affected(c, events, '0.0.0-alpha.0')).toBe(true);
    expect(affected(c, events, '0.0.0-alpha.1')).toBe(false);
    expect(affected(c, events, '0.0.1')).toBe(false);
  });

  it("sorts '0' before it even when the events are written the other way round", () => {
    const events = [{ fixed: '0.0.0-alpha.1' }, { introduced: '0' }];
    expect(rangesOf(c, events).map(r => [r.introduced, r.fixed])).toEqual([
      ['0', '0.0.0-alpha.1'],
    ]);
  });

  it('keeps a range open when an event has two closing bounds (fixed 1.0.0 and last_affected 5)', () => {
    const events = [
      { introduced: '0' },
      { fixed: '1.0.0', last_affected: '5' },
    ];
    expect(affected(c, events, '2.5.0')).toBe(true);
    expect(affected(c, events, '9.0.0')).toBe(true);
  });

  it('keeps a range open for fixed 5.0.0 with last_affected 1 as well', () => {
    const events = [
      { introduced: '0' },
      { fixed: '5.0.0', last_affected: '1' },
    ];
    expect(affected(c, events, '2.5.0')).toBe(true);
    expect(affected(c, events, '4.9.9')).toBe(true);
  });

  it('still closes at a single closing bound', () => {
    const events = [{ introduced: '0' }, { fixed: '1.0.0' }];
    expect(affected(c, events, '0.9.0')).toBe(true);
    expect(affected(c, events, '1.0.0')).toBe(false);
  });
});

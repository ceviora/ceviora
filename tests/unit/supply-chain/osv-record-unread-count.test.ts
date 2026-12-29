// @vitest-environment node
/**
 * `unreadRanges` counts a range with an event of two bounds once, in any ecosystem and of any range type (it is not
 * limited to the ranges crates.io converts).
 */
import { describe, expect, it } from 'vitest';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';

const count = (
  ecosystem: 'npm' | 'PyPI' | 'crates.io',
  type: string,
  events: object[]
) => {
  const key = { npm: 'npm', PyPI: 'pypi', 'crates.io': 'crates.io' }[
    ecosystem
  ] as 'npm' | 'pypi' | 'crates.io';
  const result = normalizeOsvRecord(
    {
      id: 'GHSA-aaaa-bbbb-cccc',
      modified: '2026-12-01T00:00:00Z',
      affected: [
        {
          package: { ecosystem, name: 'pkg' },
          ranges: [{ type, events }],
        },
      ],
    },
    ECOSYSTEMS[key]
  );
  if (!result.ok) throw new Error(result.reason);
  return result.value.unreadRanges;
};

const TWO = [{ introduced: '0' }, { fixed: '1.0.0', last_affected: '5' }];

describe('unreadRanges', () => {
  it.each([
    ['an npm SEMVER range', 'npm', 'SEMVER'],
    ['a PyPI ECOSYSTEM range', 'PyPI', 'ECOSYSTEM'],
    ['a crates.io SEMVER range', 'crates.io', 'SEMVER'],
    [
      'a crates.io ECOSYSTEM range (counted once, not twice)',
      'crates.io',
      'ECOSYSTEM',
    ],
  ] as const)(
    'is 1 for %s with a {fixed, last_affected} event',
    (_l, eco, type) => {
      expect(count(eco, type, TWO)).toBe(1);
    }
  );

  it('counts each such range once, and not a range with single-bound events', () => {
    expect(
      count('npm', 'SEMVER', [{ introduced: '0' }, { fixed: '1.0.0' }])
    ).toBe(0);
    expect(
      count('PyPI', 'ECOSYSTEM', [{ introduced: '0' }, { fixed: '1.0' }])
    ).toBe(0);
  });
});

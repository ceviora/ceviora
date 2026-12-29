// @vitest-environment node
/**
 * A record with very many range pairs is normalized whole (no argument spread of its rows). One million pairs is about
 * twice what a vitest worker's stack allows as arguments and about eight times the main thread's, so the test still
 * catches a spread when the stack grows with a Node / V8 / vitest update (TPA-1 of the fourth audit of #438).
 */
import { describe, expect, it } from 'vitest';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';

describe('a record with one million range pairs', () => {
  it('keeps every pair of one package (100 ranges of 10,000 events, within the schema)', () => {
    const events = Array.from({ length: 10_000 }, () => ({ introduced: '0' }));
    const ranges = Array.from({ length: 100 }, () => ({
      type: 'SEMVER',
      events,
    }));
    const result = normalizeOsvRecord(
      {
        id: 'MAL-2026-10',
        modified: '2026-12-01T00:00:00Z',
        affected: [{ package: { ecosystem: 'npm', name: 'p' }, ranges }],
      },
      ECOSYSTEMS.npm
    );
    if (result.ok === false) throw new Error(result.reason);
    expect(result.value.ranges).toHaveLength(1_000_000);
  });
});

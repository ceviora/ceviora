// @vitest-environment node
/** The status of a finished OSV sync run (runStatus): partial while records are left or the format looks changed. */
import { describe, expect, it } from 'vitest';
import {
  OSV_SYNC_MAX_RECORDS,
  runStatus,
} from '@/app/lib/supply-chain/osv-sync';
import { resyncCatchUpNote } from '@/app/lib/supply-chain/rollout';

describe('runStatus', () => {
  it.each([
    [{ pending: 5, handled: 5, invalid: 0, retry: 0 }, 'succeeded', 0],
    [{ pending: 5, handled: 3, invalid: 0, retry: 0 }, 'partial', 2],
    [{ pending: 5, handled: 5, invalid: 0, retry: 1 }, 'partial', 1],
    [{ pending: 0, handled: 0, invalid: 0, retry: 0 }, 'succeeded', 0],
    // 10 invalid records are a few bad records, 11 out of 1000 is more than 1%: the format probably changed
    [{ pending: 100, handled: 100, invalid: 10, retry: 0 }, 'succeeded', 0],
    [{ pending: 1000, handled: 1000, invalid: 11, retry: 0 }, 'partial', 0],
    [{ pending: 2000, handled: 2000, invalid: 11, retry: 0 }, 'succeeded', 0],
    // Exactly 1% is not more than 1%
    [{ pending: 1100, handled: 1100, invalid: 11, retry: 0 }, 'succeeded', 0],
  ] as const)('%j is %s with %d remaining', (counts, status, remaining) => {
    expect(runStatus(counts)).toEqual({ status, remaining });
  });
});

describe('resyncCatchUpNote', () => {
  it('counts runs by the sync limit per run and names the default stale age', () => {
    expect(resyncCatchUpNote(OSV_SYNC_MAX_RECORDS)).toMatch(
      /^about 1 run\(s\)/
    );
    expect(resyncCatchUpNote(OSV_SYNC_MAX_RECORDS + 1)).toMatch(
      /^about 2 run\(s\)/
    );
    expect(resyncCatchUpNote(1)).toContain('(default 2 hours)');
  });
});

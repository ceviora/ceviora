// @vitest-environment node
/** Why the sync of a project stopped, in the coverage of the API (app/lib/supply-chain/coverage.ts). */
import { describe, expect, it } from 'vitest';
import {
  coverageOf,
  readCoverage,
  type StoppedSync,
} from '@/app/lib/supply-chain/coverage';

const NOW = new Date('2026-12-23T00:00:00.000Z');
const stopped: StoppedSync = {
  reason: 'removed',
  deletesAfter: '2027-01-04T00:00:00.000Z',
};
const of = (enabled: boolean, why?: StoppedSync) =>
  coverageOf(
    {
      repository: {
        enabled,
        syncStatus: 'ok',
        installationActive: true,
        partial: false,
        workflowChecked: false,
        stopped: why,
      },
      checkedAt: NOW,
      rematchOn: true,
      advisoriesFresh: true,
    },
    NOW,
    1000
  );

describe('the reason of a stopped sync', () => {
  it('goes with the state stopped only', () => {
    expect(of(false, stopped)).toMatchObject({ state: 'stopped', stopped });
    expect(of(true, stopped)).not.toHaveProperty('stopped');
    expect(of(false)).not.toHaveProperty('stopped');
  });

  it('is read back as it was sent', () => {
    const v = of(false, stopped);
    expect(readCoverage(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });

  it.each([
    'removed',
    null,
    {},
    { reason: 'of-a-newer' },
    { reason: 'toString', deletesAfter: null },
  ])('keeps the state and drops a reason it does not know: %j', raw => {
    const read = readCoverage({ state: 'stopped', stopped: raw });
    expect(read!.state).toBe('stopped');
    expect(read).not.toHaveProperty('stopped');
  });

  it('drops a date that is not one, and a reason beside another state', () => {
    expect(
      readCoverage({
        state: 'stopped',
        stopped: { reason: 'off', deletesAfter: 'soon' },
      })!.stopped
    ).toEqual({ reason: 'off', deletesAfter: null });
    expect(readCoverage({ state: 'checked', stopped })).not.toHaveProperty(
      'stopped'
    );
  });
});

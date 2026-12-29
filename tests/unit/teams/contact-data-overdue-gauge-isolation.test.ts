// @vitest-environment node
/** One table's query failing does not leave the other table's gauge stale, and the failure still surfaces. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTACT_DATA_RETENTION_DAYS,
  contactDataOverdueAge,
  refreshContactDataMetrics,
} from '@/app/lib/teams/contact-data-retention';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');

const value = async (table: string) =>
  (await contactDataOverdueAge.get()).values.find(
    v => v.labels['table'] === table
  )?.value;

beforeEach(() => contactDataOverdueAge.reset());

describe('refreshContactDataMetrics with a failing table', () => {
  it('still sets the invitations gauge when the logs query fails, then throws the failure', async () => {
    const failure = new Error('logs timed out');
    const db = {
      $queryRaw: vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce([
          {
            oldest: new Date(
              NOW.getTime() - (CONTACT_DATA_RETENTION_DAYS + 4) * DAY
            ),
          },
        ]),
    };
    await expect(refreshContactDataMetrics(db as never, NOW)).rejects.toBe(
      failure
    );
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(await value('team_invitations')).toBeCloseTo(4, 5);
  });
});

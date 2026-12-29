// @vitest-environment node
/** The gauge of the contact-data retention: days since the oldest row that is still there came due (0 when none). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTACT_DATA_RETENTION_DAYS,
  contactDataOverdueAge,
  refreshContactDataMetrics,
} from '@/app/lib/teams/contact-data-retention';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

/** A database that answers the two queries (logs, then invitations) with the given oldest moments. */
const dbWith = (logs: Date | null, invitations: Date | null) => ({
  $queryRaw: vi
    .fn()
    .mockResolvedValueOnce([{ oldest: logs }])
    .mockResolvedValueOnce([{ oldest: invitations }]),
});

const value = async (table: string) =>
  (await contactDataOverdueAge.get()).values.find(
    v => v.labels['table'] === table
  )?.value;

beforeEach(() => contactDataOverdueAge.reset());

describe('refreshContactDataMetrics', () => {
  it('is 0 for both tables when no row is past its retention', async () => {
    await refreshContactDataMetrics(dbWith(null, null) as never, NOW);
    expect(await value('notification_logs')).toBe(0);
    expect(await value('team_invitations')).toBe(0);
  });

  it('is the days since the oldest row came due: its age minus the 30 days', async () => {
    await refreshContactDataMetrics(
      dbWith(
        daysAgo(CONTACT_DATA_RETENTION_DAYS + 5),
        daysAgo(CONTACT_DATA_RETENTION_DAYS + 2.5)
      ) as never,
      NOW
    );
    expect(await value('notification_logs')).toBeCloseTo(5, 6);
    expect(await value('team_invitations')).toBeCloseTo(2.5, 6);
  });

  it('a row exactly at the end of its 30 days is 0 days overdue, and the value is never negative', async () => {
    await refreshContactDataMetrics(
      dbWith(daysAgo(CONTACT_DATA_RETENTION_DAYS), daysAgo(1)) as never,
      NOW
    );
    expect(await value('notification_logs')).toBe(0);
    expect(await value('team_invitations')).toBe(0);
  });

  it('asks each table only for rows that the retention itself would delete (the same condition)', async () => {
    const db = dbWith(null, null);
    await refreshContactDataMetrics(db as never, NOW);
    const [logs, invitations] = db.$queryRaw.mock.calls.map(c => c[0]) as {
      sql: string;
      values: unknown[];
    }[];
    expect(logs!.sql).toContain('FROM notification_logs a');
    expect(logs!.sql).toContain('a."createdAt" < ?');
    expect(logs!.values).toEqual([daysAgo(30)]);
    expect(invitations!.sql).toContain('FROM team_invitations a');
    expect(invitations!.sql).toContain(
      `a.status IN ('ACCEPTED', 'DECLINED', 'CANCELLED') AND a."updatedAt" < ?`
    );
    expect(invitations!.sql).toContain(
      `a.status IN ('PENDING', 'EXPIRED') AND a."expiresAt" < ?`
    );
  });
});

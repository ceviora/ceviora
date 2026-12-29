// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';

const mocks = vi.hoisted(() => ({ deleteInBatches: vi.fn() }));
vi.mock('@/app/lib/db/delete-in-batches', () => ({
  deleteInBatches: mocks.deleteInBatches,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  CONTACT_DATA_RETENTION_DAYS,
  contactDataRetentionEnabled,
  expiredNotificationLogs,
  expiredTeamInvitations,
  pruneContactData,
} from '@/app/lib/teams/contact-data-retention';
import {
  CONTACT_DATA_RETENTION_CRON,
  processContactDataRetentionJob,
  warnIfContactDataRetentionOff,
} from '@/app/workers/contact-data-retention-worker';
import { logger } from '@/app/lib/monitoring/logger';

const NOW = new Date('2026-12-04T12:00:00Z');
const CUTOFF = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000);

describe('contact data retention: the conditions', () => {
  it('the age is 30 days and the cron is the free 04:29 slot', () => {
    expect(CONTACT_DATA_RETENTION_DAYS).toBe(30);
    expect(CONTACT_DATA_RETENTION_CRON).toBe('29 4 * * *');
  });

  it('a log row is expired when createdAt is before now - 30 days (strictly)', () => {
    const sql = expiredNotificationLogs('s', NOW);
    expect(sql.sql).toBe('s."createdAt" < ?');
    expect(sql.values).toEqual([CUTOFF]);
  });

  it('an invitation: finished ones by updatedAt, pending ones by expiresAt, with one cutoff', () => {
    const sql = expiredTeamInvitations('d', NOW);
    expect(sql.sql).toContain(
      `d.status IN ('ACCEPTED', 'DECLINED', 'CANCELLED') AND d."updatedAt" < ?`
    );
    expect(sql.sql).toContain(
      `d.status IN ('PENDING', 'EXPIRED') AND d."expiresAt" < ?`
    );
    expect(sql.values).toEqual([CUTOFF, CUTOFF]);
    expect(sql).toBeInstanceOf(Prisma.Sql);
  });

  it('is opt-in: only the exact value true turns it on', () => {
    expect(contactDataRetentionEnabled({})).toBe(false);
    expect(
      contactDataRetentionEnabled({ CONTACT_DATA_RETENTION_ENABLED: '1' })
    ).toBe(false);
    expect(
      contactDataRetentionEnabled({ CONTACT_DATA_RETENTION_ENABLED: 'true' })
    ).toBe(true);
  });
});

describe('pruneContactData', () => {
  afterEach(() => vi.clearAllMocks());

  it('deletes both tables, in order, with the injected time', async () => {
    mocks.deleteInBatches.mockResolvedValue({ deleted: 2, truncated: false });
    const result = await pruneContactData({} as never, { now: NOW });
    expect(mocks.deleteInBatches.mock.calls.map(c => c[1].table)).toEqual([
      'notification_logs',
      'team_invitations',
    ]);
    expect(mocks.deleteInBatches.mock.calls[0]![1].expired('x').values).toEqual(
      [CUTOFF]
    );
    expect(result.notificationLogs.deleted).toBe(2);
    expect(result.teamInvitations.deleted).toBe(2);
  });

  it('passes the batch size and the batch limit on, and sends no key when they are left out', async () => {
    mocks.deleteInBatches.mockResolvedValue({ deleted: 0, truncated: false });
    await pruneContactData({} as never, {
      now: NOW,
      batchSize: 10,
      maxBatches: 3,
    });
    for (const call of mocks.deleteInBatches.mock.calls) {
      expect(call[1].batchSize).toBe(10);
      expect(call[1].maxBatches).toBe(3);
    }
    mocks.deleteInBatches.mockClear();
    await pruneContactData({} as never, { now: NOW });
    for (const call of mocks.deleteInBatches.mock.calls) {
      expect('batchSize' in call[1]).toBe(false);
      expect('maxBatches' in call[1]).toBe(false);
    }
  });

  it('logs the Prisma error code of a failure, and no message', async () => {
    mocks.deleteInBatches
      .mockRejectedValueOnce(
        Object.assign(new Error('secret statement text'), { code: 'P2010' })
      )
      .mockResolvedValueOnce({ deleted: 0, truncated: false });
    await expect(pruneContactData({} as never, { now: NOW })).rejects.toThrow();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
      metadata: { table: 'notification_logs', code: 'P2010' },
    });
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(
      'statement text'
    );
  });

  it('a failure of the first table still runs the second, then throws', async () => {
    const boom = new Error('first failed');
    mocks.deleteInBatches
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce({ deleted: 1, truncated: false });
    await expect(pruneContactData({} as never, { now: NOW })).rejects.toBe(
      boom
    );
    expect(mocks.deleteInBatches).toHaveBeenCalledTimes(2);
  });

  it('a failure of the second table throws after the first was done', async () => {
    const boom = new Error('second failed');
    mocks.deleteInBatches
      .mockResolvedValueOnce({ deleted: 1, truncated: false })
      .mockRejectedValueOnce(boom);
    await expect(pruneContactData({} as never, { now: NOW })).rejects.toBe(
      boom
    );
  });

  it('both failing throws the first error', async () => {
    mocks.deleteInBatches
      .mockRejectedValueOnce(new Error('one'))
      .mockRejectedValueOnce(new Error('two'));
    await expect(pruneContactData({} as never)).rejects.toThrow('one');
  });
});

describe('the job and its switch', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('with the switch off a job does nothing', async () => {
    vi.stubEnv('CONTACT_DATA_RETENTION_ENABLED', '');
    await expect(processContactDataRetentionJob()).resolves.toBeNull();
    expect(mocks.deleteInBatches).not.toHaveBeenCalled();
  });

  it('warns at startup in production when it is off, and only then', () => {
    warnIfContactDataRetentionOff({ NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    warnIfContactDataRetentionOff({
      NODE_ENV: 'production',
      CONTACT_DATA_RETENTION_ENABLED: 'true',
    });
    warnIfContactDataRetentionOff({ NODE_ENV: 'development' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

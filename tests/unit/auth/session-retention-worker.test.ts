// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  batch: { marker: 'batch-client' },
  getBatchPrisma: vi.fn(),
  prune: vi.fn(),
  worker: { close: vi.fn(async () => undefined) },
  createWorker: vi.fn(),
  upsertJobScheduler: vi.fn(async () => undefined),
}));

vi.mock('@/app/lib/prisma-batch', () => ({
  getBatchPrisma: mocks.getBatchPrisma,
}));
vi.mock('@/app/lib/auth/session-retention', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/auth/session-retention')
  >()),
  pruneSessions: mocks.prune,
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker,
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));

import {
  SESSION_RETENTION_CRON,
  SESSION_RETENTION_QUEUE,
  processSessionRetentionJob,
  startSessionRetention,
  stopSessionRetention,
} from '@/app/workers/session-retention-worker';
import {
  SESSION_RETENTION_DAYS,
  expiredSessionRows,
  sessionRetentionEnabled,
} from '@/app/lib/auth/session-retention';

describe('session retention job', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBatchPrisma.mockReturnValue(mocks.batch);
    mocks.createWorker.mockReturnValue(mocks.worker);
    mocks.prune.mockResolvedValue({ deleted: 3, truncated: false });
  });
  afterEach(async () => {
    await stopSessionRetention();
    vi.unstubAllEnvs();
  });

  it('is opt-in: only the exact value true turns it on', () => {
    expect(sessionRetentionEnabled({})).toBe(false);
    expect(sessionRetentionEnabled({ SESSION_RETENTION_ENABLED: '1' })).toBe(
      false
    );
    expect(sessionRetentionEnabled({ SESSION_RETENTION_ENABLED: 'true' })).toBe(
      true
    );
  });

  it('with the switch off a job deletes nothing and does not take the batch client', async () => {
    vi.stubEnv('SESSION_RETENTION_ENABLED', '');
    await expect(processSessionRetentionJob()).resolves.toBeNull();
    expect(mocks.getBatchPrisma).not.toHaveBeenCalled();
    expect(mocks.prune).not.toHaveBeenCalled();
  });

  it('with the switch on it prunes with the batch client; a failure fails the job', async () => {
    vi.stubEnv('SESSION_RETENTION_ENABLED', 'true');
    await expect(processSessionRetentionJob()).resolves.toEqual({
      deleted: 3,
      truncated: false,
    });
    expect(mocks.prune).toHaveBeenCalledWith(mocks.batch);
    mocks.prune.mockRejectedValue(new Error('db down'));
    await expect(processSessionRetentionJob()).rejects.toThrow('db down');
  });

  it('start creates one worker and one daily scheduler', async () => {
    await startSessionRetention();
    await startSessionRetention();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'session-retention-daily',
      { pattern: SESSION_RETENTION_CRON, tz: 'UTC' },
      expect.objectContaining({ name: SESSION_RETENTION_QUEUE })
    );
  });

  it('the window is 30 days and the condition names both columns', () => {
    expect(SESSION_RETENTION_DAYS).toBe(30);
    const sql = expiredSessionRows('s', new Date('2026-11-15T00:00:00Z')).sql;
    expect(sql).toContain('"expiresAt"');
    expect(sql).toContain('"revokedAt"');
  });
});

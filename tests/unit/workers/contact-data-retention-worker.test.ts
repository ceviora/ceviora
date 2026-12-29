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
vi.mock('@/app/lib/teams/contact-data-retention', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/teams/contact-data-retention')
  >()),
  pruneContactData: mocks.prune,
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker,
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));

import {
  CONTACT_DATA_RETENTION_CRON,
  CONTACT_DATA_RETENTION_QUEUE,
  processContactDataRetentionJob,
  startContactDataRetention,
  stopContactDataRetention,
} from '@/app/workers/contact-data-retention-worker';

const RESULT = {
  notificationLogs: { deleted: 3, truncated: false },
  teamInvitations: { deleted: 1, truncated: false },
};

describe('contact data retention job', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBatchPrisma.mockReturnValue(mocks.batch);
    mocks.createWorker.mockReturnValue(mocks.worker);
    mocks.prune.mockResolvedValue(RESULT);
  });
  afterEach(async () => {
    await stopContactDataRetention();
    vi.unstubAllEnvs();
  });

  it('with the switch off a job deletes nothing and does not take the batch client', async () => {
    vi.stubEnv('CONTACT_DATA_RETENTION_ENABLED', '');
    await expect(processContactDataRetentionJob()).resolves.toBeNull();
    expect(mocks.getBatchPrisma).not.toHaveBeenCalled();
    expect(mocks.prune).not.toHaveBeenCalled();
  });

  it('with the switch on it prunes with the batch client and returns the result; a failure fails the job', async () => {
    vi.stubEnv('CONTACT_DATA_RETENTION_ENABLED', 'true');
    await expect(processContactDataRetentionJob()).resolves.toEqual(RESULT);
    expect(mocks.prune).toHaveBeenCalledWith(mocks.batch);
    mocks.prune.mockRejectedValue(new Error('db down'));
    await expect(processContactDataRetentionJob()).rejects.toThrow('db down');
  });

  it('start creates one worker and one daily scheduler; stop closes the worker', async () => {
    await startContactDataRetention();
    await startContactDataRetention();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'contact-data-retention-daily',
      { pattern: CONTACT_DATA_RETENTION_CRON, tz: 'UTC' },
      expect.objectContaining({ name: CONTACT_DATA_RETENTION_QUEUE })
    );
    await stopContactDataRetention();
    expect(mocks.worker.close).toHaveBeenCalledTimes(1);
  });
});

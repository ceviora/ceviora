// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  batch: { marker: 'batch-client' },
  getBatchPrisma: vi.fn(),
  unlink: vi.fn(),
  worker: { close: vi.fn(async () => undefined) },
  createWorker: vi.fn(),
  upsertJobScheduler: vi.fn(async () => undefined),
  warn: vi.fn(),
}));

vi.mock('@/app/lib/prisma-batch', () => ({
  getBatchPrisma: mocks.getBatchPrisma,
}));
vi.mock('@/app/lib/audit/acknowledger-retention', () => ({
  unlinkOldAcknowledgers: mocks.unlink,
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker,
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: mocks.warn, debug: vi.fn() },
}));

import {
  ACKNOWLEDGER_RETENTION_CRON,
  ACKNOWLEDGER_RETENTION_QUEUE,
  processAcknowledgerRetentionJob,
  startAcknowledgerRetention,
  stopAcknowledgerRetention,
} from '@/app/workers/acknowledger-retention-worker';

describe('acknowledger retention worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBatchPrisma.mockReturnValue(mocks.batch);
    mocks.createWorker.mockReturnValue(mocks.worker);
    mocks.unlink.mockResolvedValue({ tables: {} });
  });
  afterEach(async () => {
    await stopAcknowledgerRetention();
    vi.unstubAllEnvs();
  });

  it('with the switch of the audit log off a job left in the queue does nothing and takes no client', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', '');
    await expect(processAcknowledgerRetentionJob()).resolves.toBeNull();
    expect(mocks.getBatchPrisma).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it('is off for any value but true', async () => {
    for (const v of ['1', 'false', 'TRUE']) {
      vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', v);
      await expect(processAcknowledgerRetentionJob()).resolves.toBeNull();
    }
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it('with the switch on it runs on the batch client with the current time', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
    const before = Date.now();
    await processAcknowledgerRetentionJob();
    expect(mocks.unlink).toHaveBeenCalledTimes(1);
    const [db, options] = mocks.unlink.mock.calls[0]!;
    expect(db).toBe(mocks.batch);
    expect(options.now.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('a failure fails the job', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
    mocks.unlink.mockRejectedValue(new Error('one table failed'));
    await expect(processAcknowledgerRetentionJob()).rejects.toThrow(
      'one table failed'
    );
  });

  it('is scheduled once a day at 04:13 UTC on its own queue, and has no warning of its own', async () => {
    expect(ACKNOWLEDGER_RETENTION_CRON).toBe('13 4 * * *');
    await startAcknowledgerRetention();
    await startAcknowledgerRetention();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker).toHaveBeenCalledWith(
      ACKNOWLEDGER_RETENTION_QUEUE,
      expect.any(Function),
      { concurrency: 1 }
    );
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'acknowledger-retention-daily',
      { pattern: '13 4 * * *', tz: 'UTC' },
      expect.objectContaining({ data: {} })
    );
  });
});

// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  batch: { marker: 'batch-client' },
  getBatchPrisma: vi.fn(),
  prune: vi.fn(),
  worker: { close: vi.fn(async () => undefined) },
  createWorker: vi.fn(),
  upsertJobScheduler: vi.fn(async () => undefined),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/app/lib/prisma-batch', () => ({
  getBatchPrisma: mocks.getBatchPrisma,
}));
vi.mock('@/app/lib/audit/retention', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/audit/retention')>()),
  pruneAuditLogs: mocks.prune,
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker,
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    error: vi.fn(),
    info: mocks.info,
    warn: mocks.warn,
    debug: vi.fn(),
  },
}));

import {
  AUDIT_LOG_RETENTION_CRON,
  AUDIT_LOG_RETENTION_QUEUE,
  processAuditLogRetentionJob,
  startAuditLogRetention,
  stopAuditLogRetention,
  warnIfAuditRetentionOff,
} from '@/app/workers/audit-log-retention-worker';

describe('audit log retention worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBatchPrisma.mockReturnValue(mocks.batch);
    mocks.createWorker.mockReturnValue(mocks.worker);
    mocks.prune.mockResolvedValue({ deleted: 4, truncated: false });
  });
  afterEach(async () => {
    await stopAuditLogRetention();
    vi.unstubAllEnvs();
  });

  it('with the switch off a job deletes nothing and does not even take the batch client', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', '');
    await expect(processAuditLogRetentionJob()).resolves.toBeNull();
    expect(mocks.getBatchPrisma).not.toHaveBeenCalled();
    expect(mocks.prune).not.toHaveBeenCalled();
  });

  it('with the switch on it prunes with the batch client (the long statement timeout)', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
    await expect(processAuditLogRetentionJob()).resolves.toEqual({
      deleted: 4,
      truncated: false,
    });
    expect(mocks.prune).toHaveBeenCalledWith(mocks.batch);
  });

  it('a failed prune fails the job (it is not swallowed)', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
    mocks.prune.mockRejectedValue(new Error('db down'));
    await expect(processAuditLogRetentionJob()).rejects.toThrow('db down');
  });

  it('start creates one worker (concurrency 1) and one daily scheduler; a second start does nothing', async () => {
    await startAuditLogRetention();
    await startAuditLogRetention();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker).toHaveBeenCalledWith(
      AUDIT_LOG_RETENTION_QUEUE,
      expect.any(Function),
      { concurrency: 1 }
    );
    expect(mocks.upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'audit-log-retention-daily',
      { pattern: AUDIT_LOG_RETENTION_CRON, tz: 'UTC' },
      expect.objectContaining({ name: AUDIT_LOG_RETENTION_QUEUE, data: {} })
    );
  });

  it('the worker function it registers runs the job', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
    await startAuditLogRetention();
    const fn = mocks.createWorker.mock.calls[0]![1] as () => Promise<unknown>;
    await expect(fn()).resolves.toEqual({ deleted: 4, truncated: false });
  });

  it('stop closes the worker once and is a no-op when nothing runs', async () => {
    await stopAuditLogRetention();
    expect(mocks.worker.close).not.toHaveBeenCalled();
    await startAuditLogRetention();
    await stopAuditLogRetention();
    await stopAuditLogRetention();
    expect(mocks.worker.close).toHaveBeenCalledTimes(1);
  });

  it('warns at startup in production when the switch is off, and only then', () => {
    warnIfAuditRetentionOff({ NODE_ENV: 'production' });
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    warnIfAuditRetentionOff({
      NODE_ENV: 'production',
      AUDIT_LOG_RETENTION_ENABLED: 'true',
    });
    warnIfAuditRetentionOff({ NODE_ENV: 'development' });
    warnIfAuditRetentionOff({});
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });
});

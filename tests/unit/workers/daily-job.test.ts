// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  worker: { close: vi.fn(async () => undefined) },
  createWorker: vi.fn(),
  upsertJobScheduler: vi.fn(async () => undefined),
  info: vi.fn(),
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker,
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));
vi.mock('@/app/lib/prisma-batch', () => ({
  getBatchPrisma: () => ({ marker: 'batch' }),
}));
vi.mock('@/app/lib/notifications/retention', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/notifications/retention')
  >()),
  pruneUserNotifications: vi.fn(async (db: unknown) => ({ db })),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: mocks.info, warn: vi.fn(), debug: vi.fn() },
}));

import { scheduleDailyJob } from '@/app/workers/_lib/daily-job';
import {
  USER_NOTIFICATION_RETENTION_CRON,
  USER_NOTIFICATION_RETENTION_QUEUE,
  processUserNotificationRetentionJob,
  startUserNotificationRetention,
  stopUserNotificationRetention,
} from '@/app/workers/user-notification-retention-worker';

describe('scheduleDailyJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createWorker.mockReturnValue(mocks.worker);
  });
  const make = (enabled: () => boolean, run = vi.fn(async () => 'ran')) => ({
    run,
    job: scheduleDailyJob({
      queue: 'q',
      schedulerId: 'q-daily',
      cron: '1 2 * * *',
      enabled,
      run,
      scheduledMessage: 'scheduled q',
    }),
  });

  it('process runs only while enabled (checked at run time)', async () => {
    let on = false;
    const { job, run } = make(() => on);
    expect(await job.process()).toBeNull();
    expect(run).not.toHaveBeenCalled();
    on = true;
    expect(await job.process()).toBe('ran');
  });

  it('start registers a worker and a UTC scheduler under the fixed id, once; stop closes it', async () => {
    const { job } = make(() => true);
    await job.start();
    await job.start();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'q-daily',
      { pattern: '1 2 * * *', tz: 'UTC' },
      expect.objectContaining({ name: 'q' })
    );
    expect(mocks.info).toHaveBeenCalledWith('scheduled q', expect.anything());
    await job.stop();
    await job.stop();
    expect(mocks.worker.close).toHaveBeenCalledTimes(1);
  });
});

describe('user notification retention worker (on the shared helper)', () => {
  it('keeps its queue, cron and switch', async () => {
    vi.stubEnv('USER_NOTIFICATION_RETENTION_ENABLED', '');
    expect(await processUserNotificationRetentionJob()).toBeNull();
    await startUserNotificationRetention();
    expect(mocks.createWorker).toHaveBeenCalledWith(
      USER_NOTIFICATION_RETENTION_QUEUE,
      expect.any(Function),
      { concurrency: 1 }
    );
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'user-notification-retention-daily',
      { pattern: USER_NOTIFICATION_RETENTION_CRON, tz: 'UTC' },
      expect.objectContaining({ name: 'user-notification-retention' })
    );
    await stopUserNotificationRetention();
    vi.unstubAllEnvs();
  });

  it('with the switch on it prunes with the batch client', async () => {
    vi.stubEnv('USER_NOTIFICATION_RETENTION_ENABLED', 'true');
    try {
      expect(await processUserNotificationRetentionJob()).toEqual({
        db: { marker: 'batch' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/**
 * The crawler cron scheduler must be switchable (ENABLE_SCHEDULER), deduplicated across processes, and schedule the
 * news path only (the RSS sync and the cleanup; the CVE feeds were removed on 2026-11-13).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({
  name: 'crawler',
  add: vi.fn(async () => ({ id: '1' })),
}));

const logger = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger }));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueue: vi.fn(() => queue),
  getQueueManager: vi.fn(() => ({ getQueue: () => queue })),
}));
vi.mock('@/lib/config/redis.config', () => ({
  getBullMQConnection: vi.fn(() => ({})),
}));

describe('crawler cron scheduler', () => {
  afterEach(() => {
    delete process.env['ENABLE_SCHEDULER'];
    delete process.env['ENABLE_CRAWLER_WORKER'];
  });

  it('starts the crawler worker in server.ts unless ENABLE_CRAWLER_WORKER=false (independent of ENABLE_SCHEDULER)', async () => {
    const { isCrawlerWorkerEnabled } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    expect(isCrawlerWorkerEnabled()).toBe(true);
    process.env['ENABLE_CRAWLER_WORKER'] = 'true';
    expect(isCrawlerWorkerEnabled()).toBe(true);
    process.env['ENABLE_CRAWLER_WORKER'] = ' False ';
    expect(isCrawlerWorkerEnabled()).toBe(false);
    process.env['ENABLE_SCHEDULER'] = 'false';
    process.env['ENABLE_CRAWLER_WORKER'] = 'true';
    expect(isCrawlerWorkerEnabled()).toBe(true);
  });

  it('ENABLE_CRAWLER_WORKER accepts only true / false; anything else warns and keeps the worker enabled', async () => {
    const { isCrawlerWorkerEnabled } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    logger.warn.mockClear();
    for (const bad of ['0', 'no', 'off']) {
      process.env['ENABLE_CRAWLER_WORKER'] = bad;
      expect(isCrawlerWorkerEnabled()).toBe(true);
    }
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('ENABLE_CRAWLER_WORKER');
  });

  it('in production an invalid flag value is treated as false (fail-closed) with an error log; unset stays true', async () => {
    const { isCrawlerWorkerEnabled, isSchedulerEnabled } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    logger.error.mockClear();
    const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(isCrawlerWorkerEnabled(prod)).toBe(true);
    expect(isSchedulerEnabled(prod)).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
    for (const bad of ['0', 'no', 'off', 'flase']) {
      expect(
        isCrawlerWorkerEnabled({ ...prod, ENABLE_CRAWLER_WORKER: bad })
      ).toBe(false);
      expect(isSchedulerEnabled({ ...prod, ENABLE_SCHEDULER: bad })).toBe(
        false
      );
    }
    expect(logger.error).toHaveBeenCalledTimes(8);
    // outside production the old fallback (enabled, with a warning) is kept
    expect(
      isCrawlerWorkerEnabled({
        NODE_ENV: 'development',
        ENABLE_CRAWLER_WORKER: 'no',
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });

  it('is enabled unless ENABLE_SCHEDULER=false', async () => {
    const { isSchedulerEnabled } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    expect(isSchedulerEnabled()).toBe(true);
    process.env['ENABLE_SCHEDULER'] = 'true';
    expect(isSchedulerEnabled()).toBe(true);
    process.env['ENABLE_SCHEDULER'] = ' False ';
    expect(isSchedulerEnabled()).toBe(false);
  });

  it('accepts only true / false; anything else warns and falls back to enabled', async () => {
    const { isSchedulerEnabled } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    logger.warn.mockClear();
    for (const bad of ['0', 'no', 'off', 'yes', '1']) {
      process.env['ENABLE_SCHEDULER'] = bad;
      expect(isSchedulerEnabled()).toBe(true);
    }
    expect(logger.warn).toHaveBeenCalledTimes(5);
    process.env['ENABLE_SCHEDULER'] = 'false';
    logger.warn.mockClear();
    expect(isSchedulerEnabled()).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not start when disabled', async () => {
    process.env['ENABLE_SCHEDULER'] = 'false';
    const { CrawlerScheduler } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    const scheduler = new CrawlerScheduler();
    scheduler.start();
    expect(scheduler.isRunning()).toBe(false);
  });

  it('schedules the RSS sync and the cleanup only', async () => {
    const { CrawlerScheduler } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    const scheduler = new CrawlerScheduler();
    scheduler.start();
    try {
      expect(scheduler.isRunning()).toBe(true);
      expect(Object.keys(scheduler.getStatus().tasks).sort()).toEqual([
        'cleanup',
        'rss-sync',
      ]);
    } finally {
      scheduler.stop();
    }
  });

  it('refuses a manual trigger of a removed CVE feed job', async () => {
    const { CrawlerScheduler } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    const scheduler = new CrawlerScheduler();
    for (const name of ['nvd', 'github', 'npm-audit', 'cisa', 'dedup']) {
      await expect(scheduler.triggerJob(name)).rejects.toThrow('Unknown job');
    }
    queue.add.mockClear();
    await scheduler.triggerJob('rss');
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('gives each cron enqueue a distinct, stable deduplication id', async () => {
    const { scheduledJobOptions, SCHEDULE_DEDUP_TTL_MS } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    expect(scheduledJobOptions('rss-sync').deduplication).toEqual({
      id: 'cron:rss-sync',
      ttl: SCHEDULE_DEDUP_TTL_MS,
    });
    expect(scheduledJobOptions('rss-sync').deduplication.id).not.toBe(
      scheduledJobOptions('cleanup').deduplication.id
    );
    expect(scheduledJobOptions('x').attempts).toBe(3);
  });
});

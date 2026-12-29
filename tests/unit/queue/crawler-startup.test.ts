/**
 * server.ts starts the crawler components through startCrawlerComponents: a flag set to false means start() is not
 * called and the verification does not fail; an enabled component that is not running afterwards throws.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueue: vi.fn(),
  getQueueManager: vi.fn(),
}));
vi.mock('@/lib/config/redis.config', () => ({
  getBullMQConnection: vi.fn(() => ({})),
}));

function component(runsAfterStart = true) {
  let running = false;
  return {
    start: vi.fn(async () => {
      running = runsAfterStart;
    }),
    isRunning: () => running,
  };
}
const log = () => ({ debug: vi.fn(), warn: vi.fn() });

describe('startCrawlerComponents', () => {
  it('starts both by default', async () => {
    const { startCrawlerComponents } =
      await import('@/app/api/_lib/scheduler/crawler-startup');
    const scheduler = component();
    const worker = component();
    await startCrawlerComponents({ scheduler, worker, env: {}, log: log() });
    expect(scheduler.start).toHaveBeenCalledTimes(1);
    expect(worker.start).toHaveBeenCalledTimes(1);
  });

  it('does not start the worker when ENABLE_CRAWLER_WORKER=false, and does not fail the verification', async () => {
    const { startCrawlerComponents } =
      await import('@/app/api/_lib/scheduler/crawler-startup');
    const scheduler = component();
    const worker = component();
    const l = log();
    const result = await startCrawlerComponents({
      scheduler,
      worker,
      env: { ENABLE_CRAWLER_WORKER: 'false' },
      log: l,
    });
    expect(worker.start).not.toHaveBeenCalled();
    expect(scheduler.start).toHaveBeenCalledTimes(1);
    expect(result.workerEnabled).toBe(false);
    expect(l.debug).toHaveBeenCalledWith('> - Crawler worker: disabled');
    expect(l.warn).not.toHaveBeenCalled();
  });

  it('warns once when both are off (nothing crawls in this process)', async () => {
    const { startCrawlerComponents } =
      await import('@/app/api/_lib/scheduler/crawler-startup');
    const scheduler = component();
    const worker = component();
    const l = log();
    await startCrawlerComponents({
      scheduler,
      worker,
      env: { ENABLE_CRAWLER_WORKER: 'false', ENABLE_SCHEDULER: 'false' },
      log: l,
    });
    expect(scheduler.start).not.toHaveBeenCalled();
    expect(worker.start).not.toHaveBeenCalled();
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(l.warn.mock.calls[0]?.[0]).toContain('worker.ts');
  });

  it('throws when an enabled component is not running after start', async () => {
    const { startCrawlerComponents } =
      await import('@/app/api/_lib/scheduler/crawler-startup');
    await expect(
      startCrawlerComponents({
        scheduler: component(),
        worker: component(false),
        env: {},
        log: log(),
      })
    ).rejects.toThrow('Worker: false');
    await expect(
      startCrawlerComponents({
        scheduler: component(false),
        worker: component(),
        env: {},
        log: log(),
      })
    ).rejects.toThrow('Scheduler: false');
  });

  it('a disabled component that is not running is not a failure', async () => {
    const { startCrawlerComponents } =
      await import('@/app/api/_lib/scheduler/crawler-startup');
    await expect(
      startCrawlerComponents({
        scheduler: component(false),
        worker: component(),
        env: { ENABLE_SCHEDULER: 'false' },
        log: log(),
      })
    ).resolves.toEqual({ schedulerEnabled: false, workerEnabled: true });
  });
});

/**
 * BullMQ connects to Redis when a Queue / Worker / QueueEvents is constructed. `next build` imports route modules
 * to collect page data, so importing these modules must not construct any of them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { Queue, Worker, QueueEvents } = vi.hoisted(() => {
  const make = () =>
    vi.fn(function (this: Record<string, unknown>) {
      this['add'] = vi.fn(async () => ({ id: 'job-1' }));
      this['getWaiting'] = vi.fn(async () => []);
      this['on'] = vi.fn();
      this['close'] = vi.fn(async () => undefined);
      this['name'] = 'mock';
    });
  return { Queue: make(), Worker: make(), QueueEvents: make() };
});

vi.mock('bullmq', () => ({ Queue, Worker, QueueEvents, Job: class {} }));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/redis', () => ({ default: {} }));

const constructed = () => ({
  queue: Queue.mock.calls.length,
  worker: Worker.mock.calls.length,
  events: QueueEvents.mock.calls.length,
});

describe('importing queue-owning modules does not construct BullMQ objects', () => {
  beforeEach(() => {
    vi.resetModules();
    Queue.mockClear();
    Worker.mockClear();
    QueueEvents.mockClear();
  });

  it('the crawler scheduler and worker singletons construct nothing on import', async () => {
    await import('@/app/api/_lib/scheduler/crawler-scheduler');
    await import('@/app/api/_lib/workers/crawler-worker');
    expect(constructed()).toEqual({ queue: 0, worker: 0, events: 0 });
  });

  it('notifications/service constructs nothing on import', async () => {
    await import('@/app/api/_lib/notifications/service');
    expect(constructed()).toEqual({ queue: 0, worker: 0, events: 0 });
  });
});

describe('importing the RSS crawler modules does not connect or construct anything', () => {
  it('rss-crawler and rss-validator-store create no Redis client and no BullMQ object on import', async () => {
    vi.resetModules();
    Queue.mockClear();
    Worker.mockClear();
    QueueEvents.mockClear();
    const redisCtor = vi.fn();
    vi.doMock('ioredis', () => ({
      Redis: function (this: Record<string, unknown>) {
        redisCtor();
        this['on'] = vi.fn();
      },
      default: function () {
        redisCtor();
      },
    }));
    await import('@/app/lib/news/rss-validator-store');
    await import('@/app/lib/news/rss-crawler');
    expect(redisCtor).not.toHaveBeenCalled();
    expect(constructed()).toEqual({ queue: 0, worker: 0, events: 0 });
    vi.doUnmock('ioredis');
  });
});

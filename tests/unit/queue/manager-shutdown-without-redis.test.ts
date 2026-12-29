// @vitest-environment node
// QueueManager.shutdown() when Redis was never reached: a QueueEvents of BullMQ never closes then, and must not hold up
// the end of the process. The real BullMQ, on a port that refuses connections.
import { afterEach, expect, it, vi } from 'vitest';

vi.unmock('bullmq');
vi.unmock('ioredis');

afterEach(() => vi.unstubAllEnvs());

it('ends within a few seconds, with a worker, a queue and its events open', async () => {
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  vi.stubEnv('REDIS_HOST', '127.0.0.1');
  vi.stubEnv('REDIS_PORT', '1');
  vi.resetModules();
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  manager
    .createWorker('no-redis', async () => undefined, { concurrency: 1 })
    .on('error', () => undefined);
  manager.getQueue('no-redis').on('error', () => undefined);
  manager.getQueueEvents('no-redis').on('error', () => undefined);
  await new Promise(resolve => setTimeout(resolve, 200));
  const end = await Promise.race([
    manager.shutdown().then(() => 'ended'),
    new Promise(resolve => setTimeout(() => resolve('still open'), 15_000)),
  ]);
  expect(end).toBe('ended');
}, 30_000);

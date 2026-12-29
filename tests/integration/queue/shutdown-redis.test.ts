/**
 * QueueManager.shutdown() with jobs that are running, against a real Redis (BULLMQ_TEST_REDIS_URL; skipped when it is not
 * set): it waits for all of them, takes no new one meanwhile, and one worker that fails to close does not end the wait
 * for the others. The queue names are random and are removed afterwards.
 */
// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, type Worker } from 'bullmq';

vi.unmock('bullmq');

const redisUrl = process.env['BULLMQ_TEST_REDIS_URL'];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(!redisUrl)('stopping the workers (real Redis)', () => {
  const names = [0, 1, 2].map(i => `stop-${randomUUID()}-${i}`);
  const [slow, quick, idle] = names as [string, string, string];
  const queues = new Map<string, Queue>();

  beforeEach(() => {
    const url = new URL(redisUrl!);
    vi.stubEnv('REDIS_URL', redisUrl!);
    vi.stubEnv('REDIS_HOST', url.hostname);
    vi.stubEnv('REDIS_PORT', url.port || '6379');
    vi.resetModules();
    for (const name of names)
      queues.set(
        name,
        new Queue(name, {
          connection: { host: url.hostname, port: Number(url.port || 6379) },
        })
      );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const queue of queues.values()) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });

  /** Workers with a job of 700 ms and one of 150 ms that are running, and one that has nothing to do. */
  const running = async () => {
    const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
    const manager = getQueueManager();
    const started = new Set<string>();
    const workers = new Map<string, Worker>();
    for (const [name, ms] of [
      [slow, 700],
      [quick, 150],
      [idle, 1],
    ] as const)
      workers.set(
        name,
        manager.createWorker(
          name,
          async () => {
            started.add(name);
            await wait(ms);
          },
          { concurrency: 1 }
        )
      );
    for (const name of [slow, quick]) await queues.get(name)!.add('job', {});
    await vi.waitFor(() => expect(started.size).toBe(2), { timeout: 5000 });
    return { manager, workers };
  };
  const counts = (name: string) =>
    queues.get(name)!.getJobCounts('active', 'waiting', 'completed');

  it('waits for the jobs that are running, and takes none that comes meanwhile', async () => {
    const { manager } = await running();
    const end = manager.shutdown();
    await wait(300); // (the quick one has ended, the slow one has not)
    await queues.get(quick)!.add('late', {});
    await queues.get(idle)!.add('late', {});
    await end;
    expect(await counts(slow)).toMatchObject({ active: 0, completed: 1 });
    expect(await counts(quick)).toMatchObject({
      active: 0,
      waiting: 1,
      completed: 1,
    });
    expect(await counts(idle)).toMatchObject({ waiting: 1, completed: 0 });
  });

  it('a worker that fails to close does not end the wait for the others', async () => {
    const { manager, workers } = await running();
    const failing = workers.get(idle)!;
    const close = failing.close.bind(failing);
    failing.close = async () => {
      await close();
      throw new Error('no');
    };
    await manager.shutdown();
    expect(await counts(slow)).toMatchObject({ active: 0, completed: 1 });
  });
});

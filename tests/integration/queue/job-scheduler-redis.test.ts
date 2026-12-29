/**
 * Runs against a real Redis (BULLMQ_TEST_REDIS_URL, set by scripts/ci-local.sh; skipped when it is not set). Every test uses its own
 * random key prefix and removes it afterwards, so it never touches application queues.
 *
 * Pins:
 *  - upsertJobScheduler registers one scheduler per id (also when called twice / from two processes)
 *  - cron enqueues from two processes leave one job per tick (deduplication)
 */
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';

vi.unmock('bullmq');
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({ getQueue: vi.fn() }));

const redisUrl = process.env['BULLMQ_TEST_REDIS_URL'];
const suite = redisUrl ? describe : describe.skip;

suite('Job Scheduler migration (real Redis)', () => {
  let prefix: string;
  const open: Queue[] = [];

  const newQueue = (name = 'crawler') => {
    const url = new URL(redisUrl as string);
    const queue = new Queue(name, {
      prefix,
      connection: {
        host: url.hostname,
        port: Number(url.port || 6379),
        password: url.password || undefined,
      },
    });
    open.push(queue);
    return queue;
  };

  beforeEach(async () => {
    prefix = `test-${randomUUID()}`;
  });

  afterEach(async () => {
    for (const queue of open.splice(0)) {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
    }
  });

  it('registers one scheduler per id even when upserted twice from two queue instances', async () => {
    const a = newQueue();
    const b = newQueue();
    for (const q of [a, b]) {
      await q.upsertJobScheduler(
        'nvd-sync',
        { pattern: '0 */2 * * *', tz: 'UTC' },
        { name: 'nvd-sync', data: { jobId: 'nvd-sync' } }
      );
    }
    const schedulers = await a.getJobSchedulers();
    expect(schedulers.map(s => s?.key)).toEqual(['nvd-sync']);
    expect((await a.getDelayed()).length).toBe(1);
  });

  it('cron enqueues from two schedulers in the same tick leave one job', async () => {
    const { scheduledJobOptions } =
      await import('@/app/api/_lib/scheduler/crawler-scheduler');
    const a = newQueue();
    const b = newQueue();
    await a.add('fetch-nvd', { t: 1 }, scheduledJobOptions('nvd-sync'));
    await b.add('fetch-nvd', { t: 2 }, scheduledJobOptions('nvd-sync'));
    expect(
      await a.getJobCounts('waiting', 'delayed', 'active', 'completed')
    ).toMatchObject({ waiting: 1 });

    // another job id is not deduplicated against it
    await b.add('fetch-github', {}, scheduledJobOptions('github-sync'));
    expect((await a.getJobCounts('waiting')).waiting).toBe(2);
  });
});

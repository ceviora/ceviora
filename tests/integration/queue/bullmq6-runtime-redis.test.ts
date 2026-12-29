/**
 * What this application needs of BullMQ 6 at run time, against a real Redis (BULLMQ_TEST_REDIS_URL;
 * skipped when it is not set): a Job Scheduler goes on after its job has run (the sweeps and daily
 * jobs), an UnrecoverableError is not tried again (the outbox), and close() waits for the job that is running.
 * Every test uses its own random key prefix and removes it afterwards.
 */
// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import { guardBullmqClose } from '@/lib/config/bullmq-close-guard';

vi.unmock('bullmq');

const redisUrl = process.env['BULLMQ_TEST_REDIS_URL'];

describe.skipIf(!redisUrl)('BullMQ at run time (real Redis)', () => {
  let prefix: string;
  let queue: Queue;
  let worker: Worker | undefined;
  const connection = () => {
    const url = new URL(redisUrl!);
    return {
      host: url.hostname,
      port: Number(url.port || 6379),
      ...(url.password ? { password: url.password } : {}),
      maxRetriesPerRequest: null,
    };
  };
  const start = (run: (job: Job) => Promise<unknown>) => {
    worker = guardBullmqClose(
      new Worker('runtime', run, { prefix, connection: connection() })
    );
    const errors: string[] = [];
    worker.on('error', error => errors.push(error.message));
    return errors;
  };

  beforeEach(() => {
    prefix = `test-${randomUUID()}`;
    queue = new Queue('runtime', { prefix, connection: connection() });
  });
  afterEach(async () => {
    await worker?.close();
    worker = undefined;
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('a Job Scheduler registers the next job after one has run, and has one at a time', async () => {
    const ran: string[] = [];
    const errors = start(async job => ran.push(job.name));
    await queue.upsertJobScheduler(
      'sweep',
      { every: 200 },
      { name: 'sweep', data: {}, opts: { removeOnComplete: true } }
    );
    await vi.waitFor(() => expect(ran.length).toBeGreaterThanOrEqual(3), {
      timeout: 5000,
    });
    expect(new Set(ran)).toEqual(new Set(['sweep']));
    expect((await queue.getJobSchedulers()).map(s => s?.key)).toEqual([
      'sweep',
    ]);
    const { delayed, waiting, active } = await queue.getJobCounts(
      'delayed',
      'waiting',
      'active'
    );
    expect(delayed! + waiting! + active!).toBeLessThanOrEqual(2);
    expect(errors).toEqual([]);
  });

  it('a pattern gives the time of the next run in UTC', async () => {
    await queue.upsertJobScheduler(
      'daily',
      { pattern: '30 3 * * *', tz: 'UTC' },
      { name: 'daily', data: {} }
    );
    const [scheduler] = await queue.getJobSchedulers();
    const next = new Date(scheduler!.next!);
    expect(next.toISOString()).toMatch(/T03:30:00\.000Z$/);
    expect(next.getTime() - Date.now()).toBeGreaterThan(0);
    expect(next.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600 * 1000);
  });

  it('an UnrecoverableError fails at once; another error is tried again', async () => {
    const tries = { fatal: 0, passing: 0 };
    start(async job => {
      tries[job.name as keyof typeof tries] += 1;
      if (job.name === 'fatal') throw new UnrecoverableError('no');
      throw new Error('again');
    });
    const opts = { attempts: 3, backoff: { type: 'fixed', delay: 10 } };
    await queue.add('fatal', {}, opts);
    await queue.add('passing', {}, opts);
    await vi.waitFor(async () => expect(await queue.getFailedCount()).toBe(2), {
      timeout: 5000,
    });
    expect(tries).toEqual({ fatal: 1, passing: 3 });
  });

  it('close() waits for the job that is running', async () => {
    let done = false;
    let started = false;
    start(async () => {
      started = true;
      await new Promise(resolve => setTimeout(resolve, 300));
      done = true;
    });
    await queue.add('slow', {});
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000 });
    await worker!.close();
    expect(done).toBe(true);
    expect(await queue.getCompletedCount()).toBe(1);
  });
});

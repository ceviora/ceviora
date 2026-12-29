// @vitest-environment node
/**
 * ADR-0031 section 4 (PR-B): the worker's processor and the queue's job shape.
 */
import { describe, expect, it, vi } from 'vitest';

const deliver = vi.hoisted(() => vi.fn());
const sweep = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/prisma', () => ({ prisma: { tag: 'db' } }));
vi.mock('@/app/lib/notifications/external-delivery', () => ({
  deliverExternal: deliver,
  sweepExternal: sweep,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { UnrecoverableError } from 'bullmq';
import { SLACK_TIMEOUT_MS } from '@/app/api/_lib/notifications/channels/slack';
import { WEBHOOK_TIMEOUT_MS } from '@/app/api/_lib/notifications/channels/webhook';
import { processExternalJob } from '@/app/workers/external-notify-worker';
import {
  EXTERNAL_ATTEMPTS,
  EXTERNAL_BACKOFF_MS,
  EXTERNAL_CONCURRENCY,
  EXTERNAL_EXPIRY_MS,
  externalNotifyEnabled,
} from '@/app/lib/notifications/external-notify-config';
import {
  QueueAddTimeout,
  addExternalJobs,
  externalJobOptions,
} from '@/app/lib/notifications/external-queue';

const job = (name: string, data: unknown, attemptsMade = 0, attempts = 6) =>
  ({ name, data, attemptsMade, opts: { attempts } }) as never;

describe('the fixed numbers of ADR-0031', () => {
  it('concurrency 4, 10 s channel timeouts, 6 attempts, 30 s exponential, 24 hours', () => {
    expect(EXTERNAL_CONCURRENCY).toBe(4);
    // the 10 second timeout is the channels' own
    expect(SLACK_TIMEOUT_MS).toBe(10_000);
    expect(WEBHOOK_TIMEOUT_MS).toBe(10_000);
    expect(EXTERNAL_ATTEMPTS).toBe(6);
    expect(EXTERNAL_EXPIRY_MS).toBe(24 * 3_600_000);
    const opts = externalJobOptions('ext-1');
    expect(opts).toMatchObject({
      jobId: 'ext-1',
      attempts: 6,
      backoff: { type: 'exponential', delay: EXTERNAL_BACKOFF_MS },
      // a failed job is not kept: its id would stop the sweep from adding the row again
      removeOnFail: true,
    });
  });

  it('the flag is on only for the exact value true', () => {
    expect(externalNotifyEnabled({})).toBe(false);
    for (const v of ['', 'false', '1', 'yes', 'on'])
      expect(externalNotifyEnabled({ EXTERNAL_NOTIFY_ENABLED: v })).toBe(false);
    expect(externalNotifyEnabled({ EXTERNAL_NOTIFY_ENABLED: 'true' })).toBe(
      true
    );
  });
});

describe('processExternalJob', () => {
  it('runs the delivery of the row named by the job, with the attempt number', async () => {
    deliver.mockResolvedValueOnce({ outcome: 'delivered' });
    await processExternalJob(job('deliver', { logId: 'ext-1' }, 2));
    expect(deliver).toHaveBeenCalledWith({ tag: 'db' }, 'ext-1', {
      attempt: 3,
      maxAttempts: 6,
    });
  });

  it('throws on a temporary failure so that BullMQ waits and retries', async () => {
    deliver.mockResolvedValueOnce({
      outcome: 'retry',
      code: 'DESTINATION_UNAVAILABLE',
    });
    const error = await processExternalJob(
      job('deliver', { logId: 'ext-1' })
    ).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(error.message).not.toMatch(/https?:/);
  });

  it('does not throw for a permanent failure or a skipped row (no retry)', async () => {
    deliver.mockResolvedValueOnce({
      outcome: 'failed',
      code: 'DESTINATION_REJECTED',
    });
    await expect(
      processExternalJob(job('deliver', { logId: 'ext-1' }))
    ).resolves.toBeDefined();
    deliver.mockResolvedValueOnce({
      outcome: 'skipped',
      reason: 'not-pending',
    });
    await expect(
      processExternalJob(job('deliver', { logId: 'ext-1' }))
    ).resolves.toBeDefined();
  });

  it('never retries a job it cannot trust: an unknown name, no id, an id that is not a string or too long', async () => {
    deliver.mockClear();
    for (const bad of [
      job('whatever', { logId: 'ext-1' }),
      job('deliver', {}),
      job('deliver', { logId: 42 }),
      job('deliver', { logId: '' }),
      job('deliver', { logId: 'x'.repeat(200) }),
      job('deliver', undefined),
    ])
      await expect(processExternalJob(bad)).rejects.toBeInstanceOf(
        UnrecoverableError
      );
    expect(deliver).not.toHaveBeenCalled();
  });

  it('runs the sweep', async () => {
    sweep.mockResolvedValueOnce({ expired: 0, queued: 0 });
    await expect(processExternalJob(job('sweep', {}))).resolves.toEqual({
      expired: 0,
      queued: 0,
    });
  });
});

describe('addExternalJobs', () => {
  it('adds one job per row, holding the row id only, in one call', async () => {
    const q = { addBulk: vi.fn(async () => []) };
    await addExternalJobs(['ext-a', 'ext-b'], q as never);
    const jobs = (
      q.addBulk.mock.calls[0] as unknown as [
        Array<{ name: string; data: object; opts: { jobId: string } }>,
      ]
    )[0];
    expect(jobs.map(j => j.data)).toEqual([
      { logId: 'ext-a' },
      { logId: 'ext-b' },
    ]);
    expect(jobs.map(j => j.opts.jobId)).toEqual(['ext-a', 'ext-b']);
    expect(jobs.every(j => j.name === 'deliver')).toBe(true);
  });

  it('adds nothing for no rows, and gives up when Redis does not answer in time', async () => {
    const q = { addBulk: vi.fn(() => new Promise<never>(() => undefined)) };
    await addExternalJobs([], q as never);
    expect(q.addBulk).not.toHaveBeenCalled();
    await expect(
      addExternalJobs(['ext-a'], q as never, 20, { pause: { until: 0 } })
    ).rejects.toThrow(/timed out/);
  });
});

describe('after a queue add timed out', () => {
  // each test has its own pause and clock: nothing is shared through the module
  const hanging = () => ({
    addBulk: vi.fn(() => new Promise<never>(() => undefined)),
  });

  it('the producer adds nothing for 30 seconds and says so (false); the sweep still tries; then it adds again', async () => {
    const pause = { until: 0 };
    const q = hanging();
    await expect(
      addExternalJobs(['ext-a'], q as never, 10, { now: () => 1000, pause })
    ).rejects.toBeInstanceOf(QueueAddTimeout);
    expect(pause.until).toBe(31_000);
    expect(q.addBulk).toHaveBeenCalledTimes(1);

    // the producer, within the pause: no call, no wait
    const fine = { addBulk: vi.fn(async () => []) };
    expect(
      await addExternalJobs(['ext-a'], fine as never, 10, {
        now: () => 30_999,
        pause,
      })
    ).toBe(false);
    expect(fine.addBulk).not.toHaveBeenCalled();

    // the sweep is what the producer leaves the work to: it always tries
    expect(
      await addExternalJobs(['ext-a'], fine as never, 10, {
        now: () => 30_999,
        pause,
        force: true,
      })
    ).toBe(true);
    expect(fine.addBulk).toHaveBeenCalledTimes(1);

    // after the pause
    expect(
      await addExternalJobs(['ext-a'], fine as never, 10, {
        now: () => 31_000,
        pause,
      })
    ).toBe(true);
    expect(fine.addBulk).toHaveBeenCalledTimes(2);
  });

  it('an error that is not the deadline does not start a pause, even when its message looks like it', async () => {
    const pause = { until: 0 };
    for (const error of [
      new Error('ECONNREFUSED'),
      new Error('queue add timed out after 5 ms'),
    ]) {
      const broken = {
        addBulk: vi.fn(async () => {
          throw error;
        }),
      };
      await expect(
        addExternalJobs(['ext-a'], broken as never, 10, { now: () => 1, pause })
      ).rejects.toBe(error);
    }
    expect(pause.until).toBe(0);
  });

  it('the default pause is the process one: a timeout on it pauses a producer that passes no pause', async () => {
    const q = hanging();
    await expect(
      addExternalJobs(['ext-a'], q as never, 10)
    ).rejects.toBeInstanceOf(QueueAddTimeout);
    const fine = { addBulk: vi.fn(async () => []) };
    expect(await addExternalJobs(['ext-a'], fine as never)).toBe(false);
    expect(
      await addExternalJobs(['ext-a'], fine as never, 10, { force: true })
    ).toBe(true);
  });
});

describe('a completed job is not kept', () => {
  /** BullMQ's rule for a `jobId` that exists: the add is ignored; `removeOnComplete: true` removes a job at its end */
  function bullLikeQueue() {
    const jobs = new Map<string, { removeOnComplete: unknown }>();
    return {
      jobs,
      added: [] as string[],
      complete(id: string) {
        if (jobs.get(id)?.removeOnComplete === true) jobs.delete(id);
      },
      addBulk: vi.fn(async function (
        this: unknown,
        list: Array<{ opts: { jobId: string; removeOnComplete: unknown } }>
      ) {
        const self = this as { added: string[] };
        for (const { opts } of list)
          if (!jobs.has(opts.jobId)) {
            jobs.set(opts.jobId, { removeOnComplete: opts.removeOnComplete });
            self.added.push(opts.jobId);
          }
        return [];
      }),
    };
  }

  it('a row made again with the id of a delivered row is added, because the finished job is gone', async () => {
    const q = bullLikeQueue();
    const fake = { addBulk: (l: never) => q.addBulk.call(q, l) };
    expect(externalJobOptions('ext-a').removeOnComplete).toBe(true);
    await addExternalJobs(['ext-a'], fake as never, 1000, { force: true });
    q.complete('ext-a'); // delivered; the row was deleted by the retention, then made again
    await addExternalJobs(['ext-a'], fake as never, 1000, { force: true });
    expect(q.added).toEqual(['ext-a', 'ext-a']);
  });
});

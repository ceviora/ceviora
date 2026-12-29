import { describe, expect, it } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { NOTIFY_JOB_DELIVER } from '@/app/lib/supply-chain/notify-queue';
import {
  addNotifyJob,
  NOTIFY_BACKOFF_MS,
  NOTIFY_JOB_ATTEMPTS,
  notifyJobOptions,
  notifyQueueEnabled,
} from '@/app/lib/supply-chain/notify-queue';
import { processNotifyJob } from '@/app/workers/supply-chain-notify-worker';

describe('supply-chain-notify queue', () => {
  it('is on unless SUPPLY_CHAIN_NOTIFY_QUEUE says off', () => {
    expect(notifyQueueEnabled({})).toBe(true);
    expect(notifyQueueEnabled({ SUPPLY_CHAIN_NOTIFY_QUEUE: 'on' })).toBe(true);
    for (const off of ['off', 'OFF', 'false', '0', ' off '])
      expect(notifyQueueEnabled({ SUPPLY_CHAIN_NOTIFY_QUEUE: off })).toBe(
        false
      );
  });

  it('names the job after the audit row and keeps a failed job (the DLQ)', () => {
    expect(notifyJobOptions('abc', {})).toEqual({
      jobId: 'abc',
      attempts: NOTIFY_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: NOTIFY_BACKOFF_MS },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: false,
    });
    const test = { NODE_ENV: 'test', SUPPLY_CHAIN_NOTIFY_BACKOFF_MS: '20' };
    expect(notifyJobOptions('abc', test).backoff).toEqual({
      type: 'exponential',
      delay: 20,
    });
    // Outside the tests the override is not read
    expect(
      notifyJobOptions('abc', { ...test, NODE_ENV: 'production' }).backoff
    ).toEqual({ type: 'exponential', delay: NOTIFY_BACKOFF_MS });
    // Anything that is not a positive integer is ignored
    expect(
      notifyJobOptions('abc', {
        NODE_ENV: 'test',
        SUPPLY_CHAIN_NOTIFY_BACKOFF_MS: '-5',
      }).backoff
    ).toEqual({ type: 'exponential', delay: NOTIFY_BACKOFF_MS });
  });

  it('gives up on an add that does not finish, so a request never waits for Redis', async () => {
    const never = { add: () => new Promise(() => undefined) };
    const started = Date.now();
    await expect(addNotifyJob('abc', never as never, 50)).rejects.toThrow(
      'timed out'
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('fails a job of an unknown name for good (UnrecoverableError), without touching a row', async () => {
    await expect(
      processNotifyJob({
        name: 'deliver',
        data: { auditId: 'x' },
        attemptsMade: 0,
        opts: {},
      })
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('refuses a job without an audit id (job data is not trusted)', async () => {
    for (const data of [
      {},
      { auditId: '' },
      { auditId: 5 },
      { auditId: 'x'.repeat(65) },
    ])
      await expect(
        processNotifyJob({
          name: NOTIFY_JOB_DELIVER,
          data: data as never,
          attemptsMade: 0,
          opts: {},
        })
      ).rejects.toThrow('without an audit id');
  });
});

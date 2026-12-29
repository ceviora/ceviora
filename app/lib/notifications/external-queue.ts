/**
 * ADR-0031 section 4: the `external-notify` queue. The job carries only the id of the outbox row
 * (`notification_logs.id`); the destination URL is never in a job. The row is the source of truth, so a job that could
 * not be added loses nothing: the worker's sweep adds it again.
 *
 * Importing this file connects to nothing: the Queue is built on first use.
 */
import { Queue, type JobsOptions } from 'bullmq';
import { getBullMQConnection } from '@/lib/config/redis.config';
import { lazyInstance } from '@/lib/config/lazy-instance';
import { guardQueueClose } from '@/lib/config/bullmq-close-guard';
import { logger } from '@/app/lib/monitoring/logger';
import {
  EXTERNAL_ATTEMPTS,
  EXTERNAL_BACKOFF_MS,
  EXTERNAL_ENQUEUE_TIMEOUT_MS,
  EXTERNAL_JOB_DELIVER,
  EXTERNAL_NOTIFY_QUEUE,
  EXTERNAL_QUEUE_PAUSE_MS,
} from './external-notify-config';
import { withTimeout } from '@/app/lib/news/with-timeout';

export interface ExternalJobData {
  /** The outbox row. Never trusted: the row is read by this id and nothing else is taken from the job. */
  logId?: string;
}

export type ExternalQueue = Pick<Queue<ExternalJobData>, 'addBulk'>;

let lastQueueError: string | null = null;
export const externalQueue: Queue<ExternalJobData> = lazyInstance(() => {
  const queue = new Queue<ExternalJobData>(EXTERNAL_NOTIFY_QUEUE, {
    connection: getBullMQConnection(),
  });
  queue.on('error', error => {
    if (error.message === lastQueueError) return;
    lastQueueError = error.message;
    logger.warn('external-notify queue error', {
      metadata: { error: error.message },
    });
  });
  return guardQueueClose(queue);
});

export function externalJobOptions(logId: string): JobsOptions {
  return {
    // The row id is the job id: adding the same row twice (the producer, then the sweep) is one job
    jobId: logId,
    attempts: EXTERNAL_ATTEMPTS,
    backoff: { type: 'exponential', delay: EXTERNAL_BACKOFF_MS },
    // The row keeps the record of a delivery. A completed job is not kept either: a row made again with the same id
    // (its person saved the destination again after the retention) must not be ignored by a job that still exists
    removeOnComplete: true,
    // A failed job is not kept: its id would be taken, and the sweep could not add the row again
    removeOnFail: true,
  };
}

/** The queue add did not answer in time */
export class QueueAddTimeout extends Error {
  constructor(ms: number) {
    super(`queue add timed out after ${ms} ms`);
    this.name = 'QueueAddTimeout';
  }
}

/** When the producer may try the queue again (ms on the clock of `AddOptions.now`). One per process by default. */
export interface QueuePause {
  until: number;
}
const processPause: QueuePause = { until: 0 };

export interface AddOptions {
  /** The sweep always tries: it is what the producer leaves the work to */
  force?: boolean;
  /** The clock in ms, for a test */
  now?: () => number;
  /** The pause to read and set; a test passes its own */
  pause?: QueuePause;
}

/**
 * Adds the delivery jobs of the rows in one call. Throws `QueueAddTimeout` when Redis does not answer within the
 * timeout, and then, for EXTERNAL_QUEUE_PAUSE_MS, the producer (not the sweep: `force`) adds nothing in this process
 * and returns false, so that a Redis that hangs does not cost every incident the whole timeout; the sweep queues the
 * rows. Returns whether it added; with `force` it never returns false (it adds or throws).
 */
export async function addExternalJobs(
  logIds: readonly string[],
  queue: ExternalQueue = externalQueue,
  timeoutMs = EXTERNAL_ENQUEUE_TIMEOUT_MS,
  options: AddOptions = {}
): Promise<boolean> {
  if (logIds.length === 0) return true;
  const now = options.now ?? Date.now;
  const pause = options.pause ?? processPause;
  if (!options.force && now() < pause.until) return false;
  const timeout = new QueueAddTimeout(timeoutMs);
  try {
    await withTimeout(
      queue.addBulk(
        logIds.map(logId => ({
          name: EXTERNAL_JOB_DELIVER,
          data: { logId },
          opts: externalJobOptions(logId),
        }))
      ),
      timeoutMs,
      () => timeout
    );
    return true;
  } catch (error) {
    // the very error the deadline made, not a message that looks like it
    if (error === timeout) pause.until = now() + EXTERNAL_QUEUE_PAUSE_MS;
    throw error;
  }
}

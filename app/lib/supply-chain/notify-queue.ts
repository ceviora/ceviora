/**
 * PTL-2' (ADR-0023): the hand-over of a suspicious-submission notification to the `supply-chain-notify` queue.
 *
 * The audit row of the detection (written in the transaction of the submission) is the source of truth; the job only
 * carries its id, and it is also the `jobId`, so adding the same row twice (the request, then the sweep) is one job.
 * Adding never delays or fails the CI check: it runs after the commit, is not awaited by the response, has a timeout,
 * and a failure is written on the audit row, where the worker's sweep (and the `undelivered` gauge) finds it.
 *
 * Fail-closed: with `SUPPLY_CHAIN_NOTIFY_QUEUE=off` nothing is sent from the web process. The notification is not
 * lost: the row stays undelivered, it is counted (log + metric `channel="queue"` + gauge), and a worker with the queue
 * on delivers it within the sweep's horizon.
 *
 * Importing this file connects to nothing: the Queue is built on first use.
 */
import { Queue, type JobsOptions } from 'bullmq';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { getBullMQConnection } from '@/lib/config/redis.config';
import { lazyInstance } from '@/lib/config/lazy-instance';
import { guardQueueClose } from '@/lib/config/bullmq-close-guard';
import { logger } from '@/app/lib/monitoring/logger';
import { findingNotifyConfig } from './finding-notify-config';
import {
  recordFindingNotification,
  recordNotificationFailure,
} from './metrics';
import type { SuspiciousEvent } from './suspicious';

export const SUPPLY_CHAIN_NOTIFY_QUEUE = 'supply-chain-notify';
/** Job names are specific to what they deliver: a later notification (a finding) gets its own name or queue. */
export const NOTIFY_JOB_DELIVER = 'suspicious-deliver';
export const NOTIFY_JOB_SWEEP = 'sweep';
/** Findings (a compromised or vulnerable version): the payload is only `{ projectId }` (ADR-0023 section 5). */
export const NOTIFY_JOB_FINDING = 'finding-deliver';
/** BullMQ: the larger the number, the lower the priority. A suspicious submission (priority 0) goes first. */
export const FINDING_JOB_PRIORITY = 10;
/** BullMQ deduplication id: one pending job per project; it ends when that job completes or fails. */
export const findingDedupeId = (projectId: string) => `finding-${projectId}`;
/** Attempts of a delivery job, with exponential backoff: 30 s, 1 min, 2 min, 4 min between them. */
export const NOTIFY_JOB_ATTEMPTS = 5;
export const NOTIFY_BACKOFF_MS = 30_000;
/** How long the request side waits for Redis before it gives up and leaves the row to the sweep. */
export const NOTIFY_ENQUEUE_TIMEOUT_MS = 3000;

/** `auditId` for `suspicious-deliver`, `projectId` for `finding-deliver`; the sweep carries neither. Never trusted. */
export interface NotifyJobData {
  auditId?: string;
  projectId?: string;
}

/** The part of a BullMQ Queue the producer and the sweep use (a test can pass its own). */
export type NotifyQueue = Pick<Queue<NotifyJobData>, 'add'> &
  Partial<Pick<Queue<NotifyJobData>, 'getJob'>>;

export function notifyQueueEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const v = (env['SUPPLY_CHAIN_NOTIFY_QUEUE'] ?? '').trim().toLowerCase();
  return !['off', 'false', '0'].includes(v);
}

/** Whether the notice of a new finding is sent in this environment: its own switch and start time, and the queue. */
export function findingNoticesSent(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return findingNotifyConfig(env).enabled && notifyQueueEnabled(env);
}

/**
 * A failed job stays in the queue (`removeOnFail: false`: this queue is its own dead-letter store, unlike the other
 * queues, which remove a failed job at once or within 7 days) so that it can be inspected and replayed.
 */
export function notifyJobOptions(
  auditId: string,
  env: NodeJS.ProcessEnv = process.env
): JobsOptions {
  return { jobId: auditId, ...notifyRetryOptions(env) };
}

/** The attempts, backoff and retention of a delivery job, without its id. */
export function notifyRetryOptions(
  env: NodeJS.ProcessEnv = process.env
): JobsOptions {
  // SUPPLY_CHAIN_NOTIFY_BACKOFF_MS shortens the base delay for the tests with a real Redis; it is not read otherwise
  const override =
    env['NODE_ENV'] === 'test'
      ? Number(env['SUPPLY_CHAIN_NOTIFY_BACKOFF_MS'])
      : NaN;
  const delay =
    Number.isInteger(override) && override > 0 ? override : NOTIFY_BACKOFF_MS;
  return {
    attempts: NOTIFY_JOB_ATTEMPTS,
    backoff: { type: 'exponential', delay },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: false,
  };
}

let lastQueueError: string | null = null;
export const notifyQueue: Queue<NotifyJobData> = lazyInstance(() => {
  const queue = new Queue<NotifyJobData>(SUPPLY_CHAIN_NOTIFY_QUEUE, {
    connection: getBullMQConnection(),
  });
  // Without a listener a connection error is thrown from the event emitter; log it once per distinct message
  queue.on('error', error => {
    if (error.message === lastQueueError) return;
    lastQueueError = error.message;
    logger.warn('supply-chain-notify queue error', {
      metadata: { error: error.message },
    });
  });
  // Closing while still connecting (Redis down) must not leave an unhandled error behind
  return guardQueueClose(queue);
});

let override: NotifyQueue | null = null;
/** Tests only: replaces the queue the producer and the sweep add to (null restores the real one). */
export function setNotifyQueueForTesting(queue: NotifyQueue | null): void {
  override = queue;
}
export function currentNotifyQueue(): NotifyQueue {
  return override ?? notifyQueue;
}

export async function addNotifyJob(
  auditId: string,
  queue: NotifyQueue = currentNotifyQueue(),
  timeoutMs = NOTIFY_ENQUEUE_TIMEOUT_MS
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      queue.add(NOTIFY_JOB_DELIVER, { auditId }, notifyJobOptions(auditId)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`queue add timed out after ${timeoutMs} ms`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function markEnqueueFailed(
  db: PrismaClient,
  auditId: string,
  reason: string
): Promise<void> {
  const patch = JSON.stringify({ enqueueFailed: true, enqueueError: reason });
  await db.$executeRaw`UPDATE audit_logs SET details = details || ${patch}::jsonb WHERE id = ${auditId}`;
}

/**
 * After the commit of the submission: adds the delivery job. Never throws (the CI check answers either way).
 * Returns whether the job was added.
 */
export async function enqueueSuspiciousNotification(
  db: PrismaClient,
  event: SuspiciousEvent
): Promise<boolean> {
  if (!event.notify) {
    logger.info('Suspicious submission notification suppressed', {
      metadata: {
        projectId: event.projectId,
        kind: event.kind,
        auditId: event.auditId,
      },
    });
    return false;
  }
  let reason: string;
  if (!notifyQueueEnabled()) {
    reason = 'queue-disabled';
    logger.error(
      'Suspicious submission NOT sent: SUPPLY_CHAIN_NOTIFY_QUEUE is off (a worker with the queue on delivers it later)',
      { metadata: { projectId: event.projectId, auditId: event.auditId } }
    );
  } else {
    try {
      await addNotifyJob(event.auditId);
      return true;
    } catch (error) {
      reason = (error as Error).message.slice(0, 200);
      logger.error(
        'Suspicious submission notification could not be queued; the worker sweep will pick it up',
        { metadata: { projectId: event.projectId, auditId: event.auditId } },
        error as Error
      );
    }
  }
  recordNotificationFailure('queue');
  await markEnqueueFailed(db, event.auditId, reason).catch(error =>
    logger.error(
      'Could not record the failed hand-over on the audit row',
      { metadata: { auditId: event.auditId } },
      error as Error
    )
  );
  return false;
}

export async function addFindingJob(
  projectId: string,
  queue: NotifyQueue = currentNotifyQueue(),
  timeoutMs = NOTIFY_ENQUEUE_TIMEOUT_MS
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      // No custom jobId (BullMQ v6 rejects ':'): the deduplication id makes a signal that arrives while a job of the
      // project is pending one job; once that job has completed (or failed) the next signal is a new job at once
      queue.add(
        NOTIFY_JOB_FINDING,
        { projectId },
        {
          ...notifyRetryOptions(),
          priority: FINDING_JOB_PRIORITY,
          deduplication: { id: findingDedupeId(projectId) },
        }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`queue add timed out after ${timeoutMs} ms`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * After a finding was created or reopened (and committed): tells the worker to look at the project. The row is the
 * source of truth (`notifiedAt IS NULL`), so a failure here loses nothing: the worker's sweep adds the job again.
 * Does nothing while the notification is off. Never throws. Returns whether a job was added.
 */
export async function enqueueFindingNotify(
  projectId: string,
  queue: NotifyQueue = currentNotifyQueue()
): Promise<boolean> {
  if (!findingNoticesSent()) return false;
  try {
    await addFindingJob(projectId, queue);
    return true;
  } catch (error) {
    recordFindingNotification('queue', 'failed');
    logger.warn('Finding notification could not be queued; the sweep will', {
      metadata: { projectId, error: (error as Error).message.slice(0, 200) },
    });
    return false;
  }
}

/**
 * The hand-over of a re-match job (ADR-0023 section 5) to the `supply-chain-rematch` queue.
 *
 * One job per OSV sync run: its `jobId` is the run id, so adding it twice (the sync, then the sweep) is one job. The
 * source of truth is `osv_sync_runs.rematchedAt`; a job that was never added (Redis was down, the sync process exited)
 * is found by the worker's sweep. Adding never fails the sync. Importing this file connects to nothing: the Queue is
 * built on first use.
 *
 * A separate queue (not `osv-sync`): that worker has concurrency 1 and a run of every 15 minutes, and a long re-match
 * must not hold the next sync back.
 */
import { Queue, type JobsOptions } from 'bullmq';
import { guardBullmqClose } from '@/lib/config/bullmq-close-guard';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { getBullMQConnection } from '@/lib/config/redis.config';
import { lazyInstance } from '@/lib/config/lazy-instance';
import { logger } from '@/app/lib/monitoring/logger';
import { findRunsToRematch, rematchEnabled } from './rematch';

export const SUPPLY_CHAIN_REMATCH_QUEUE = 'supply-chain-rematch';
export const REMATCH_JOB_RUN = 'rematch-run';
export const REMATCH_JOB_SWEEP = 'sweep';
export const REMATCH_JOB_ATTEMPTS = 3;
export const REMATCH_BACKOFF_MS = 60_000;
export const REMATCH_ENQUEUE_TIMEOUT_MS = 3000;
/** How long a failed job (out of attempts) stays in Redis; the sweep cannot add the same run again meanwhile. */
export const REMATCH_FAILED_JOB_KEEP_S = 6 * 3600;

export interface RematchJobData {
  runId: string;
}

/** The part of a BullMQ Queue the producer and the sweep use (a test can pass its own). */
export type RematchQueue = Pick<Queue<RematchJobData>, 'add'>;

export const rematchQueue: Queue<RematchJobData> = lazyInstance(() => {
  const queue = new Queue<RematchJobData>(SUPPLY_CHAIN_REMATCH_QUEUE, {
    connection: getBullMQConnection(),
  });
  queue.on('error', error =>
    logger.warn('supply-chain-rematch queue error', {
      metadata: { error: error.message },
    })
  );
  // Closing while still connecting (Redis down) must not leave an unhandled error behind
  return guardBullmqClose(queue);
});

/**
 * `removeOnFail: { age: 6 h }`: a job that ran out of attempts stays for 6 hours, and while it stays, the sweep's `add`
 * of the same `jobId` does nothing. That is the backoff of a run that fails every time (it is retried at most once
 * per 6 hours, not every 2 minutes); after that the sweep adds it again. The failure is in the log and the
 * pending-runs gauge.
 */
export function rematchJobOptions(runId: string): JobsOptions {
  return {
    jobId: runId,
    attempts: REMATCH_JOB_ATTEMPTS,
    backoff: { type: 'exponential', delay: REMATCH_BACKOFF_MS },
    removeOnComplete: true,
    removeOnFail: { age: REMATCH_FAILED_JOB_KEEP_S },
  };
}

export async function addRematchJob(
  runId: string,
  queue: RematchQueue = rematchQueue,
  timeoutMs = REMATCH_ENQUEUE_TIMEOUT_MS
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      queue.add(REMATCH_JOB_RUN, { runId }, rematchJobOptions(runId)),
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
 * After a sync run finished: queues its re-match (only with SUPPLY_CHAIN_REMATCH_ENABLED=true). Never throws (the
 * sync's result stands either way); a failure is left to the sweep. A `skipped` run stored nothing and gets no job.
 * Returns whether a job was added.
 */
export async function enqueueRematch(
  run: { runId: string; status: string },
  queue?: RematchQueue
): Promise<boolean> {
  if (!rematchEnabled() || run.status === 'skipped') return false;
  try {
    await addRematchJob(run.runId, queue);
    return true;
  } catch (error) {
    logger.warn('Re-match job could not be queued; the sweep will pick it up', {
      metadata: { runId: run.runId, error: (error as Error).message },
    });
    return false;
  }
}

/** Queues a job for every finished run that has not been re-matched. Returns the run ids it handed over. */
export async function sweepRematch(
  db: Pick<PrismaClient, '$queryRaw'>,
  queue: RematchQueue = rematchQueue
): Promise<string[]> {
  const added: string[] = [];
  for (const id of await findRunsToRematch(db)) {
    try {
      await addRematchJob(id, queue);
      added.push(id);
    } catch (error) {
      logger.warn('Sweep could not queue a re-match job', {
        metadata: { runId: id, error: (error as Error).message },
      });
    }
  }
  return added;
}

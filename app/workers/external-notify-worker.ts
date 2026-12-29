/**
 * Worker of the `external-notify` queue (ADR-0031 section 4, PR-B): sends the outbox rows of the Slack and webhook
 * notifications (concurrency 4, 6 attempts, exponential back-off), and every EXTERNAL_SWEEP_EVERY_MS fails the rows
 * older than 24 hours and queues the rows that never got a job. Started from worker.ts only, and only while
 * EXTERNAL_NOTIFY_ENABLED is `true`; importing this file connects to nothing.
 */
import { UnrecoverableError, type Job, type Worker } from 'bullmq';
import { isLazyInstanceCreated } from '@/lib/config/lazy-instance';
import { logger } from '@/app/lib/monitoring/logger';
import {
  EXTERNAL_ATTEMPTS,
  EXTERNAL_CONCURRENCY,
  EXTERNAL_JOB_DELIVER,
  EXTERNAL_JOB_SWEEP,
  EXTERNAL_NOTIFY_QUEUE,
  EXTERNAL_SWEEP_EVERY_MS,
  externalNotifyEnabled,
} from '@/app/lib/notifications/external-notify-config';
import {
  externalQueue,
  type ExternalJobData,
} from '@/app/lib/notifications/external-queue';

export { externalNotifyEnabled };

/** Runs one job. Exported so that a test can call it without a queue. */
export async function processExternalJob(
  job: Pick<Job<ExternalJobData>, 'name' | 'data' | 'attemptsMade' | 'opts'>
) {
  if (job.name !== EXTERNAL_JOB_SWEEP && job.name !== EXTERNAL_JOB_DELIVER)
    throw new UnrecoverableError(
      `external-notify: unknown job name ${String(job.name).slice(0, 60)}`
    );
  const [{ prisma }, delivery] = await Promise.all([
    import('@/app/lib/prisma'),
    import('@/app/lib/notifications/external-delivery'),
  ]);
  if (job.name === EXTERNAL_JOB_SWEEP) return delivery.sweepExternal(prisma);
  const logId = job.data?.logId;
  // The job data is not trusted: the row is looked up by this id and nothing else is taken from the job
  if (typeof logId !== 'string' || logId.length === 0 || logId.length > 128)
    throw new UnrecoverableError('external-notify job without a row id');
  const result = await delivery.deliverExternal(prisma, logId, {
    attempt: job.attemptsMade + 1,
    maxAttempts: job.opts?.attempts ?? EXTERNAL_ATTEMPTS,
  });
  // A temporary failure: BullMQ waits the back-off and tries again
  if (result.outcome === 'retry')
    throw new Error(`external-notify: temporary failure (${result.code})`);
  return result;
}

let worker: Worker | null = null;

export async function startExternalNotify(): Promise<void> {
  if (worker) return;
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  worker = getQueueManager().createWorker(
    EXTERNAL_NOTIFY_QUEUE,
    async job => processExternalJob(job),
    { concurrency: EXTERNAL_CONCURRENCY }
  );
  // A fixed scheduler id: a restart or a second worker process does not add a second schedule
  await externalQueue.upsertJobScheduler(
    'external-notify-sweep',
    { every: EXTERNAL_SWEEP_EVERY_MS },
    {
      name: EXTERNAL_JOB_SWEEP,
      data: {},
      opts: {
        removeOnComplete: { count: 20 },
        removeOnFail: { age: 24 * 3600 },
        attempts: 1,
      },
    }
  );
  // Do not wait for the first scheduled run after a restart
  await processExternalJob({
    name: EXTERNAL_JOB_SWEEP,
    data: {},
    attemptsMade: 0,
    opts: { attempts: 1 },
  }).catch(error =>
    logger.warn('Startup sweep of external notifications failed', {
      metadata: { error: (error as Error).message },
    })
  );
  logger.info('external-notify worker started', {
    metadata: { concurrency: EXTERNAL_CONCURRENCY },
  });
}

export async function stopExternalNotify(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (isLazyInstanceCreated(externalQueue))
    await externalQueue.close().catch(() => undefined);
}

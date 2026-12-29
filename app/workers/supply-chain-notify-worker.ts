/**
 * Worker of the `supply-chain-notify` queue (ADR-0023, PTL-2'): delivers the suspicious-submission notifications, and
 * every SWEEP_EVERY_MS looks for the ones that never got a job (Redis was down when the request tried, the web process
 * exited first, the queue was off). Started from worker.ts only; importing this file connects to nothing.
 *
 * Off with SUPPLY_CHAIN_NOTIFY_QUEUE=off (the producer then sends nothing either: see notify-queue.ts).
 */
import { UnrecoverableError, type Job, type Worker } from 'bullmq';
import { isLazyInstanceCreated } from '@/lib/config/lazy-instance';
import { logger } from '@/app/lib/monitoring/logger';
import {
  NOTIFY_JOB_ATTEMPTS,
  NOTIFY_JOB_DELIVER,
  NOTIFY_JOB_FINDING,
  NOTIFY_JOB_SWEEP,
  SUPPLY_CHAIN_NOTIFY_QUEUE,
  notifyQueue,
  notifyQueueEnabled,
  type NotifyJobData,
} from '@/app/lib/supply-chain/notify-queue';

export const SWEEP_EVERY_MS = 2 * 60 * 1000;
export const NOTIFY_WORKER_CONCURRENCY = 5;

/** Runs one job (a delivery attempt, or the sweep). Exported so that a test can call it without a queue. */
export async function processNotifyJob(
  job: Pick<Job<NotifyJobData>, 'name' | 'data' | 'attemptsMade' | 'opts'>
) {
  // A job of a name this worker does not know (a newer release's, a stray add): never retried
  if (
    job.name !== NOTIFY_JOB_SWEEP &&
    job.name !== NOTIFY_JOB_DELIVER &&
    job.name !== NOTIFY_JOB_FINDING
  )
    throw new UnrecoverableError(
      `supply-chain-notify: unknown job name ${String(job.name).slice(0, 60)}`
    );
  const [{ prisma }, delivery] = await Promise.all([
    import('@/app/lib/prisma'),
    import('@/app/lib/supply-chain/suspicious-delivery'),
  ]);
  if (job.name === NOTIFY_JOB_SWEEP) {
    const { sweepFindings } =
      await import('@/app/lib/supply-chain/finding-delivery');
    // Independent sweeps: one failing must not stop (or hide the failure of) the other
    const [suspicious, findings] = await Promise.allSettled([
      delivery.sweepUndelivered(prisma),
      sweepFindings(prisma),
    ]);
    if (findings.status === 'rejected')
      logger.warn('Sweep of finding notifications failed', {
        metadata: { error: (findings.reason as Error).message },
      });
    if (suspicious.status === 'rejected') throw suspicious.reason;
    return suspicious.value;
  }
  const finalAttempt =
    job.attemptsMade + 1 >= (job.opts?.attempts ?? NOTIFY_JOB_ATTEMPTS);
  if (job.name === NOTIFY_JOB_FINDING) {
    const projectId = job.data?.projectId;
    // The job data is not trusted: the project is looked up by this id and nothing else is taken from the job
    if (
      typeof projectId !== 'string' ||
      projectId.length === 0 ||
      projectId.length > 64
    )
      throw new UnrecoverableError(
        'supply-chain-notify finding job without a project id'
      );
    const { deliverFindings } =
      await import('@/app/lib/supply-chain/finding-delivery');
    return deliverFindings(prisma, projectId, { finalAttempt });
  }
  const auditId = job.data?.auditId;
  // The job data is not trusted: the row is looked up by this id and nothing else is taken from the job
  if (
    typeof auditId !== 'string' ||
    auditId.length === 0 ||
    auditId.length > 64
  )
    throw new Error('supply-chain-notify job without an audit id');
  return delivery.deliverSuspicious(prisma, auditId, { finalAttempt });
}

let worker: Worker | null = null;

export async function startSupplyChainNotify(): Promise<void> {
  if (worker) return;
  if (!notifyQueueEnabled()) {
    logger.warn(
      'supply-chain-notify worker not started: SUPPLY_CHAIN_NOTIFY_QUEUE is off, suspicious notifications are not sent'
    );
    return;
  }
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  worker = getQueueManager().createWorker(
    SUPPLY_CHAIN_NOTIFY_QUEUE,
    async job => processNotifyJob(job),
    { concurrency: NOTIFY_WORKER_CONCURRENCY }
  );
  // A job out of attempts (or stalled for good) may never have reached the processor on its last attempt: close its row
  worker.on('failed', (job, error) => {
    void (async () => {
      const [{ prisma }, delivery] = await Promise.all([
        import('@/app/lib/prisma'),
        import('@/app/lib/supply-chain/suspicious-delivery'),
      ]);
      await delivery.handleNotifyJobFailed(prisma, job, error);
    })().catch(e =>
      logger.error(
        'Could not close the row of a failed notification job',
        { metadata: { jobId: job?.id } },
        e as Error
      )
    );
  });
  // A fixed scheduler id: a restart or a second worker process does not add a second schedule
  await notifyQueue.upsertJobScheduler(
    'supply-chain-notify-sweep',
    { every: SWEEP_EVERY_MS },
    {
      name: NOTIFY_JOB_SWEEP,
      data: { auditId: '' },
      opts: {
        removeOnComplete: { count: 20 },
        removeOnFail: { age: 24 * 3600 },
        attempts: 1,
      },
    }
  );
  // Do not wait for the first scheduled run after a restart
  await processNotifyJob({
    name: NOTIFY_JOB_SWEEP,
    data: { auditId: '' },
    attemptsMade: 0,
    opts: { attempts: 1 },
  }).catch(error =>
    logger.warn('Startup sweep of suspicious notifications failed', {
      metadata: { error: (error as Error).message },
    })
  );
  logger.info('supply-chain-notify worker started', {
    metadata: { everyMs: SWEEP_EVERY_MS },
  });
}

export async function stopSupplyChainNotify(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (isLazyInstanceCreated(notifyQueue))
    await notifyQueue.close().catch(() => undefined);
  const { closeInAppEmitter } =
    await import('@/app/lib/supply-chain/in-app-emitter');
  await closeInAppEmitter();
}

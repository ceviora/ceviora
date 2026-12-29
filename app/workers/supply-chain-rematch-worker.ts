/**
 * Worker of the `supply-chain-rematch` queue (ADR-0023 section 5): re-matches the advisories of one OSV sync run
 * against the dependency sets in use (job `rematch-run`, `jobId` = run id), and every SWEEP_EVERY_MS adds a job for the
 * finished runs that have no `rematchedAt` (the sync could not reach Redis, the process exited, a job ran out of
 * attempts). Concurrency 1: two re-matches never overlap.
 *
 * Opt-in with SUPPLY_CHAIN_REMATCH_ENABLED=true, and only after `pnpm supply-chain:rollout mark-runs --apply` has marked
 * the runs that existed before (otherwise every past run is re-matched and every finding notified at once; ADR-0023
 * section 5, 反映の手順 (2)). Started from worker.ts only; importing this file connects to nothing.
 */
import { UnrecoverableError, type Job, type Worker } from 'bullmq';
import { logger } from '@/app/lib/monitoring/logger';
import {
  REMATCH_JOB_RUN,
  REMATCH_JOB_SWEEP,
  SUPPLY_CHAIN_REMATCH_QUEUE,
  type RematchJobData,
} from '@/app/lib/supply-chain/rematch-queue';
import { rematchEnabled } from '@/app/lib/supply-chain/rematch';

export const REMATCH_SWEEP_EVERY_MS = 2 * 60 * 1000;

export function supplyChainRematchEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return rematchEnabled(env);
}

/** Runs one job (a re-match of a run, or the sweep). Exported so that a test can call it without a queue. */
export async function processRematchJob(
  job: Pick<Job<RematchJobData>, 'name' | 'data'>
) {
  // A job left in Redis from when the switch was on must not write findings once it is off
  if (!rematchEnabled()) return null;
  // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
  const [{ getBatchPrisma }, queue, { rematchRun }] = await Promise.all([
    import('@/app/lib/prisma-batch'),
    import('@/app/lib/supply-chain/rematch-queue'),
    import('@/app/lib/supply-chain/rematch'),
  ]);
  const db = getBatchPrisma();
  if (job.name === REMATCH_JOB_SWEEP) return queue.sweepRematch(db);
  if (job.name !== REMATCH_JOB_RUN)
    throw new UnrecoverableError(
      `supply-chain-rematch: unknown job name ${String(job.name).slice(0, 60)}`
    );
  // The job data is not trusted: the run is looked up by this id and nothing else is taken from the job
  const runId = job.data?.runId;
  if (typeof runId !== 'string' || runId.length === 0 || runId.length > 64)
    throw new UnrecoverableError('supply-chain-rematch job without a run id');
  return rematchRun(db, runId);
}

let worker: Worker | null = null;

export async function startSupplyChainRematch(): Promise<void> {
  if (worker) return;
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  worker = manager.createWorker(
    SUPPLY_CHAIN_REMATCH_QUEUE,
    async job => processRematchJob(job),
    { concurrency: 1 }
  );
  // A fixed scheduler id: a restart or a second worker process does not add a second schedule
  await manager.getQueue(SUPPLY_CHAIN_REMATCH_QUEUE).upsertJobScheduler(
    'supply-chain-rematch-sweep',
    { every: REMATCH_SWEEP_EVERY_MS },
    {
      name: REMATCH_JOB_SWEEP,
      data: { runId: '' },
      opts: {
        removeOnComplete: { count: 20 },
        removeOnFail: { age: 24 * 3600 },
        attempts: 1,
      },
    }
  );
  // Do not wait for the first scheduled run after a restart
  await processRematchJob({
    name: REMATCH_JOB_SWEEP,
    data: { runId: '' },
  }).catch(error =>
    logger.warn('Startup sweep of re-match runs failed', {
      metadata: { error: (error as Error).message },
    })
  );
  logger.info('supply-chain-rematch worker started', {
    metadata: { sweepEveryMs: REMATCH_SWEEP_EVERY_MS },
  });
}

export async function stopSupplyChainRematch(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}

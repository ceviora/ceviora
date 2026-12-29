/**
 * Schedules the retention of the CI dependency check data (ADR-0023, DB-1): one BullMQ worker with concurrency 1 and a
 * Job Scheduler that runs once a day (03:17 UTC), so several worker processes do not prune at the same time (the job
 * also takes an advisory lock, see retention.ts).
 *
 * Opt-in with SUPPLY_CHAIN_RETENTION_ENABLED=true. After the retention it also deletes what a project (or team) deleted
 * 30 days ago left behind (app/lib/supply-chain/deleted-projects.ts). Started from worker.ts only; importing this file
 * connects to nothing.
 */
import type { Worker } from 'bullmq';
import { errorCode, errorName } from '@/app/lib/monitoring/error-code';
import { logger } from '@/app/lib/monitoring/logger';

export const SUPPLY_CHAIN_RETENTION_QUEUE = 'supply-chain-retention';
export const SUPPLY_CHAIN_RETENTION_CRON = '17 3 * * *';
const SCHEDULER_ID = 'supply-chain-retention-daily';

export function supplyChainRetentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['SUPPLY_CHAIN_RETENTION_ENABLED'] === 'true';
}

export async function processSupplyChainRetentionJob() {
  // A job left in Redis from when the switch was on must not delete anything once it is off
  if (!supplyChainRetentionEnabled()) return null;
  // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s, which the
  // statements of a first run over a large table exceed
  const [
    { getBatchPrisma },
    { runRetention },
    { purgeDeletedProjectFindings },
  ] = await Promise.all([
    import('@/app/lib/prisma-batch'),
    import('@/app/lib/supply-chain/retention'),
    import('@/app/lib/supply-chain/deleted-projects'),
  ]);
  const db = getBatchPrisma();
  const result = await runRetention(db);
  // What a project deleted 30 days ago (or whose team was) left behind. Not a phase of runRetention: it does not need
  // the phase lock, and a failure here is for tomorrow, not for the result of the run above
  try {
    await purgeDeletedProjectFindings(db, () => new Date());
  } catch (error) {
    logger.error('Deleted project purge failed', {
      metadata: { code: errorCode(error), kind: errorName(error) },
    });
  }
  return result;
}

let worker: Worker | null = null;

export async function startSupplyChainRetention(): Promise<void> {
  if (worker) return;
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  worker = manager.createWorker(
    SUPPLY_CHAIN_RETENTION_QUEUE,
    async () => processSupplyChainRetentionJob(),
    { concurrency: 1 }
  );
  await manager.getQueue(SUPPLY_CHAIN_RETENTION_QUEUE).upsertJobScheduler(
    SCHEDULER_ID,
    { pattern: SUPPLY_CHAIN_RETENTION_CRON, tz: 'UTC' },
    {
      name: 'supply-chain-retention',
      data: {},
      opts: {
        removeOnComplete: { count: 30 },
        removeOnFail: { age: 7 * 24 * 3600 },
        attempts: 1,
      },
    }
  );
  logger.info('Supply-chain retention scheduled', {
    metadata: { cron: SUPPLY_CHAIN_RETENTION_CRON },
  });
}

export async function stopSupplyChainRetention(): Promise<void> {
  if (!worker) return;
  await worker.close();
  worker = null;
}

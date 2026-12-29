/**
 * Schedules the OSV mirror (ADR-0023): one BullMQ worker with concurrency 1 and a Job Scheduler every 15 minutes, so
 * several worker processes never sync the same ecosystem at the same time.
 *
 * Opt-in with OSV_SYNC_ENABLED=true: the first import downloads every npm record (about 230 000), which a development
 * machine should not do by accident. Started from worker.ts only; importing this file connects to nothing.
 *
 * The ecosystems are those of OSV_SYNC_ECOSYSTEMS (registry keys, npm when unset; ADR-0032 section 5). Each has its own
 * scheduler; the scheduler of a registry ecosystem that is not switched on is removed, so turning one off stops it.
 */
import type { OsvSource } from '@/app/lib/supply-chain/osv-source';
import type { Worker } from 'bullmq';
import { logger } from '@/app/lib/monitoring/logger';
import {
  ECOSYSTEMS,
  osvSyncEcosystems,
  readOsvSyncEcosystems,
} from '@/app/lib/supply-chain/ecosystems';

export const OSV_SYNC_QUEUE = 'osv-sync';
export const OSV_SYNC_EVERY_MS = 15 * 60 * 1000;

export function osvSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['OSV_SYNC_ENABLED'] === 'true';
}

/** One for the process: it keeps the last index of each ecosystem, so an unchanged one is not downloaded again. */
let osvSource: OsvSource | null = null;

export async function processOsvSyncJob(ecosystem: string) {
  // Job data is not trusted: only an ecosystem that is switched on now is synced (a job queued before it was switched
  // off is refused, not run)
  if (!(osvSyncEcosystems() as readonly string[]).includes(ecosystem))
    throw new Error(`unsupported ecosystem: ${ecosystem}`);
  const [{ prisma }, { runOsvSync }, { createOsvSource }] = await Promise.all([
    import('@/app/lib/prisma'),
    import('@/app/lib/supply-chain/osv-sync'),
    import('@/app/lib/supply-chain/osv-source'),
  ]);
  const skipped: string[] = [];
  const result = await runOsvSync({
    db: prisma,
    source: (osvSource ??= createOsvSource()),
    ecosystem,
    onSkip: id => {
      if (skipped.length < 20) skipped.push(id);
    },
  });
  // The re-match is a job of its own (ADR-0023 section 5); a failed hand-over is left to its sweep
  const { enqueueRematch } =
    await import('@/app/lib/supply-chain/rematch-queue');
  await enqueueRematch(result);
  logger.info('OSV sync finished', {
    metadata: {
      ecosystem,
      ...result,
      skippedSample: skipped,
    },
  });
  return result;
}

let worker: Worker | null = null;

export async function startOsvSync(): Promise<void> {
  if (worker) return;
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  worker = manager.createWorker(
    OSV_SYNC_QUEUE,
    async job => processOsvSyncJob(String(job.data?.ecosystem ?? '')),
    {
      concurrency: 1,
    }
  );
  const queue = manager.getQueue(OSV_SYNC_QUEUE);
  const { keys: ecosystems, unknown } = readOsvSyncEcosystems();
  // The count only, not the entries (an environment value is not logged)
  if (unknown > 0)
    logger.warn(
      `OSV_SYNC_ECOSYSTEMS has ${unknown} entry(ies) that are not a known ecosystem key; they are left out`
    );
  // OSV_SYNC_ECOSYSTEMS is the whole list, not an addition to npm: without npm, npm is not synced and its CI checks go
  // stale after SUPPLY_CHAIN_STALE_AFTER_MS (fail-closed). Said once at start, with the registry key only
  if (!(ecosystems as readonly string[]).includes('npm'))
    logger.warn(
      'OSV_SYNC_ECOSYSTEMS does not list npm: npm advisories are not synced, and npm CI checks will answer stale'
    );
  for (const key of Object.keys(ECOSYSTEMS))
    if (
      !(ecosystems as readonly string[]).includes(key) &&
      (await queue.removeJobScheduler(`osv-sync-${key}`))
    )
      logger.warn(
        `OSV sync for ${key} was switched off (not in OSV_SYNC_ECOSYSTEMS): its schedule was removed`
      );
  for (const ecosystem of ecosystems) {
    // A fixed scheduler id per ecosystem: scheduling again (restart, second process) does not add a second schedule
    await queue.upsertJobScheduler(
      `osv-sync-${ecosystem}`,
      { every: OSV_SYNC_EVERY_MS },
      {
        name: 'osv-sync',
        data: { ecosystem },
        opts: {
          removeOnComplete: { count: 50 },
          removeOnFail: { age: 7 * 24 * 3600 },
          attempts: 1,
        },
      }
    );
  }
  logger.info('OSV sync scheduled', {
    metadata: { ecosystems: [...ecosystems], everyMs: OSV_SYNC_EVERY_MS },
  });
}

export async function stopOsvSync(): Promise<void> {
  if (!worker) return;
  await worker.close();
  worker = null;
}

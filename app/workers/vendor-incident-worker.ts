/**
 * ADR-0024 pillar 2: the scheduled job that matches `SecurityNews`, reads the vendors' feeds (when allowed), creates the
 * notices and delivers them. One BullMQ worker with concurrency 1 and a Job Scheduler (every 30 minutes), and a
 * database advisory lock around the whole run, so that two worker processes (or a run that is still going when the next
 * one starts) never read and send at the same time: a run that does not get the lock does nothing.
 *
 * Two switches (`app/lib/vendors/flags.ts`, both off by default):
 * - VENDOR_INCIDENT_JOB_ENABLED: the scheduler is registered and the job runs. A job left in Redis from a time it was on
 *   does nothing once it is off.
 * - VENDOR_INCIDENT_FETCH_ENABLED: the run may also read the feeds from the network. Off by default (DNS rebinding is
 *   pinned by safeOutboundFetch; the switch waits for each vendor's terms, ADR-0024). With it off, news is still matched and notices are still created and delivered.
 *
 * A stage that fails (a feed, the news match) is logged and does not stop the next one: a notice that is ready is sent
 * even when the news match threw. Started from worker.ts only; importing this file connects to nothing.
 */
import type { Worker } from 'bullmq';
import { z } from 'zod';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { withAdvisoryLock } from '@/app/lib/database/advisory-lock';
import { vendorIncidentFlags } from '@/app/lib/vendors/flags';

export const VENDOR_INCIDENT_QUEUE = 'vendor-incident-sync';
export const VENDOR_INCIDENT_CRON = '*/30 * * * *';
const SCHEDULER_ID = 'vendor-incident-sync-30min';
/** The key of the advisory lock of one run. */
export const VENDOR_INCIDENT_LOCK_KEY = 7241001024;

export function vendorIncidentEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return vendorIncidentFlags(env).job;
}

export { withAdvisoryLock };

/**
 * The data of a job. `{}` (the scheduler) runs every stage. `{ stages: 'notify' }` (put by a manual registration, so
 * that the teams see it now and not up to 30 minutes later) only creates and delivers the notices: an API call never
 * causes a fetch from the network.
 */
export const VendorIncidentJobDataSchema = z.union([
  z.object({ stages: z.literal('notify') }).strict(),
  z.object({}).strict(),
]);
export type VendorIncidentStages = 'all' | 'notify';

/** What a job's data asks for; anything that is not one of the known shapes runs every stage, as the scheduler's. */
export function jobStages(data: unknown): VendorIncidentStages {
  const parsed = VendorIncidentJobDataSchema.safeParse(data);
  return parsed.success && 'stages' in parsed.data ? 'notify' : 'all';
}

export interface JobDeps {
  db?: PrismaClient;
  /** Tests: replace a stage. */
  ingestNews?: typeof import('@/app/lib/vendors/incidents').ingestVendorNews;
  ingestFeeds?: typeof import('@/app/lib/vendors/incidents').ingestVendorFeeds;
  notifyDeps?: import('@/app/lib/vendors/notify').NotifyDeps;
  feed?: import('@/app/lib/vendors/incidents').IngestDeps['feed'];
}

export async function processVendorIncidentJob(
  env: NodeJS.ProcessEnv = process.env,
  deps: JobDeps = {},
  stages: VendorIncidentStages = 'all'
): Promise<Record<string, unknown> | null> {
  const flags = vendorIncidentFlags(env);
  if (!flags.job) return null;
  const [incidents, notify] = await Promise.all([
    import('@/app/lib/vendors/incidents'),
    import('@/app/lib/vendors/notify'),
  ]);
  const db = deps.db ?? (await import('@/app/lib/prisma')).prisma;
  const ingestNews = deps.ingestNews ?? incidents.ingestVendorNews;
  const ingestFeeds = deps.ingestFeeds ?? incidents.ingestVendorFeeds;

  const locked = await withAdvisoryLock(
    db,
    VENDOR_INCIDENT_LOCK_KEY,
    async () => {
      const summary: Record<string, unknown> = {
        stages,
        fetch: stages === 'all' && flags.fetch,
      };
      const stage = async <T>(
        name: string,
        run: () => Promise<T>
      ): Promise<T | null> => {
        try {
          return await run();
        } catch (error) {
          summary[`${name}Failed`] = true;
          logger.error(
            `Vendor incident stage failed: ${name}`,
            { metadata: { stage: name } },
            error as Error
          );
          return null;
        }
      };
      // the `now` a caller gives (tests) is the clock of every stage; without it each stage reads the real time. It is not
      // fixed to the start of the job in production: a feed item published after that would be read as dated in the future
      const clock = deps.notifyDeps?.now ? { now: deps.notifyDeps.now } : {};
      if (stages === 'all') {
        const vendors =
          (await stage('loadVendors', () => incidents.loadVendors(db))) ?? [];
        summary['vendors'] = vendors.length;
        if (flags.fetch)
          summary['feeds'] = await stage('feeds', () =>
            ingestFeeds(db, vendors, {
              ...(deps.feed ? { feed: deps.feed } : {}),
              ...clock,
            })
          );
        summary['news'] = await stage('news', () =>
          ingestNews(db, vendors, clock)
        );
      }
      // the delivery reads the time taken before the notices are created, so its window starts no later than theirs and a
      // notice created in this run is never given up on in the same run (the notices read their own time, as before)
      const deliveryNow = deps.notifyDeps?.now ?? new Date();
      summary['noticesCreated'] = await stage('notices', () =>
        notify.createPendingNotices(db, deps.notifyDeps?.now)
      );
      summary['delivery'] = await stage('delivery', () =>
        notify.deliverPendingNotices(db, {
          ...deps.notifyDeps,
          now: deliveryNow,
        })
      );
      return summary;
    }
  );
  if (!locked.ran) {
    // A notify-only run that loses the lock is retried by BullMQ (its job has attempts): otherwise a manual incident
    // could wait for the next 30-minute run when a regular run in another worker had just passed its notice stage
    if (stages === 'notify')
      throw new Error('Vendor incident notice run: another run holds the lock');
    logger.info('Vendor incident job skipped: another run holds the lock');
    return { skipped: 'locked' };
  }
  logger.info('Vendor incident job finished', { metadata: locked.value });
  return locked.value;
}

/** The worker's processor: the job's data picks the stages (`run` is replaced in tests). */
export function vendorIncidentProcessor(
  job: { data?: unknown },
  run: typeof processVendorIncidentJob = processVendorIncidentJob
) {
  return run(process.env, {}, jobStages(job.data));
}

/** The job can be on with nothing to read (a fresh environment has no feed): said at the start, as what is off is. */
export async function warnNoVendorSource(
  env: NodeJS.ProcessEnv = process.env,
  db?: Pick<PrismaClient, 'securityNewsSource' | 'saasVendor'>
): Promise<void> {
  try {
    const { vendorSourceExists } = await import('@/app/lib/vendors/service');
    const client = (db ??
      (await import('@/app/lib/prisma')).prisma) as PrismaClient;
    if (!(await vendorSourceExists(client, vendorIncidentFlags(env).fetch)))
      logger.warn(
        'The vendor job has nothing to read (no registered news feed was read in the last 24 hours, and no feed of a vendor is fetched): vendor breaches are not looked for. After a long stop this can clear with the next fetch'
      );
  } catch (error) {
    logger.error(
      'Could not check the sources of the vendor job',
      {},
      error as Error
    );
  }
}

let worker: Worker | null = null;

export async function startVendorIncidentSync(): Promise<void> {
  if (worker) return;
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  worker = manager.createWorker(
    VENDOR_INCIDENT_QUEUE,
    vendorIncidentProcessor,
    { concurrency: 1 }
  );
  await manager.getQueue(VENDOR_INCIDENT_QUEUE).upsertJobScheduler(
    SCHEDULER_ID,
    { pattern: VENDOR_INCIDENT_CRON, tz: 'UTC' },
    {
      name: 'vendor-incident-sync',
      data: {},
      opts: {
        removeOnComplete: { count: 30 },
        removeOnFail: { age: 7 * 24 * 3600 },
        attempts: 1,
      },
    }
  );
  logger.info('Vendor incident sync scheduled', {
    metadata: { cron: VENDOR_INCIDENT_CRON },
  });
  await warnNoVendorSource();
}

export async function stopVendorIncidentSync(): Promise<void> {
  if (!worker) return;
  await worker.close();
  worker = null;
}

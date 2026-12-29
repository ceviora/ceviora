/**
 * One-off cleanup of the Redis state that the removed legacy CVE monitoring feature left behind (2026-11-13).
 *
 * - Job Schedulers that the old news aggregation registered on the `crawler` queue (`upsertJobScheduler`: nvd-sync,
 *   rss-sync, full-aggregation, cleanup, source-*). Nothing consumes those job names any more, so every tick would
 *   fail with "Unknown job type" for ever. The web process now schedules the RSS sync and the cleanup with node-cron
 *   (app/api/_lib/scheduler/crawler-scheduler.ts), not with Job Schedulers.
 * - Jobs of the removed types that wait in the `crawler` / `analytics` queues.
 * - Queues that no consumer reads any more: their waiting jobs stay in Redis with their payloads.
 *
 * Everything is matched against the fixed allowlists below. A dry run (the default) only counts. The functions take
 * a minimal queue interface so the plan is testable without Redis; scripts/cleanup-legacy-queues.ts wires BullMQ.
 */

export const SCHEDULER_QUEUE = 'crawler';
export const LEGACY_SCHEDULER_IDS: readonly string[] = [
  'nvd-sync',
  'rss-sync',
  'full-aggregation',
  'cleanup',
];
export const LEGACY_SCHEDULER_PREFIXES: readonly string[] = ['source-'];

/** Job names of the removed feeds (queue name -> job names). Jobs with other names are never touched. */
export const LEGACY_JOB_NAMES: Readonly<Record<string, readonly string[]>> = {
  crawler: [
    'fetch-nvd',
    'fetch-cisa-kev',
    'fetch-github-advisories',
    'npm-audit-scan',
    'deduplicate-vulnerabilities',
    'process-news',
  ],
  analytics: ['update-metrics'],
};

/** Queues that lost their consumer. */
export const ORPHAN_QUEUES: readonly string[] = [
  'correlation',
  'reports',
  'report-generation',
  'report-scheduler',
  'alert-processing',
  'dashboard-metrics',
  'data-retention',
  'notification',
];

export interface JobLike {
  name: string;
  remove(): Promise<void>;
}

export interface QueueLike {
  name: string;
  getJobSchedulers(
    start?: number,
    end?: number,
    asc?: boolean
  ): Promise<Array<{ key?: string; id?: string }>>;
  removeJobScheduler(id: string): Promise<boolean>;
  getJobs(types: string[]): Promise<JobLike[]>;
  getJobCounts(): Promise<Record<string, number>>;
  obliterate(opts: { force: boolean }): Promise<void>;
}

export interface CleanupReport {
  applied: boolean;
  schedulers: Array<{ queue: string; id: string }>;
  legacyJobs: Array<{ queue: string; name: string; count: number }>;
  orphanQueues: Array<{ queue: string; jobs: number }>;
}

export function isLegacySchedulerId(id: string): boolean {
  return (
    LEGACY_SCHEDULER_IDS.includes(id) ||
    LEGACY_SCHEDULER_PREFIXES.some(p => id.startsWith(p))
  );
}

const JOB_STATES = ['waiting', 'delayed', 'failed', 'completed', 'paused'];

export async function cleanupLegacyQueues(
  open: (name: string) => QueueLike,
  apply: boolean
): Promise<CleanupReport> {
  const report: CleanupReport = {
    applied: apply,
    schedulers: [],
    legacyJobs: [],
    orphanQueues: [],
  };

  const crawler = open(SCHEDULER_QUEUE);
  for (const s of await crawler.getJobSchedulers(0, -1, true)) {
    const id = s.key ?? s.id;
    if (!id || !isLegacySchedulerId(id)) continue;
    report.schedulers.push({ queue: SCHEDULER_QUEUE, id });
    if (apply) await crawler.removeJobScheduler(id);
  }

  for (const [queueName, names] of Object.entries(LEGACY_JOB_NAMES)) {
    const queue = open(queueName);
    const counts = new Map<string, number>();
    for (const job of await queue.getJobs(JOB_STATES)) {
      if (!names.includes(job.name)) continue;
      counts.set(job.name, (counts.get(job.name) ?? 0) + 1);
      if (apply) await job.remove();
    }
    for (const [name, count] of counts) {
      report.legacyJobs.push({ queue: queueName, name, count });
    }
  }

  for (const queueName of ORPHAN_QUEUES) {
    const queue = open(queueName);
    const counts = await queue.getJobCounts();
    const jobs = Object.values(counts).reduce((a, b) => a + b, 0);
    if (jobs === 0) continue;
    report.orphanQueues.push({ queue: queueName, jobs });
    if (apply) await queue.obliterate({ force: true });
  }

  return report;
}

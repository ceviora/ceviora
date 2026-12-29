/**
 * Worker of the `github-app-sync` queue (ADR-0026 section 3): every minute it picks up the marks the web wrote
 * (installation repository lists, repository pushes), and once a day it reconciles every active repository, deletes
 * expired install states and purges installations removed 30 days ago.
 *
 * Opt-in with GITHUB_APP_SYNC_ENABLED=true. The App's private key is read from GITHUB_APP_PRIVATE_KEY_FILE by this
 * process only, at the first sync. Started from worker.ts only; importing this file connects to nothing.
 */
import { UnrecoverableError, type Job, type Worker } from 'bullmq';
import { logger } from '@/app/lib/monitoring/logger';
import { intEnv } from '@/lib/config/int-env';
import {
  githubAppSyncFlagEnabled,
  workflowScanFlagEnabled,
} from '@/app/lib/github-app/eligibility';

export const GITHUB_APP_SYNC_QUEUE = 'github-app-sync';
export const GITHUB_APP_JOB_TICK = 'sync-tick';
export const GITHUB_APP_JOB_DAILY = 'daily';
export const GITHUB_APP_TICK_EVERY_MS = 60_000;
export const GITHUB_APP_DAILY_CRON = '17 3 * * *';

export { githubAppSyncFlagEnabled as githubAppSyncEnabled } from '@/app/lib/github-app/eligibility';

/**
 * GITHUB_APP_POLL_INTERVAL_MS (ADR-0026 section 3): for an environment that no webhook reaches, a tick marks the
 * repositories not checked for this many milliseconds (60000 to 86400000). Unset or empty is off, and so is a value
 * that is not accepted (warned about once): no request goes out on a setting that cannot be read. Read by the worker only.
 */
export function githubAppPollIntervalMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  return intEnv(
    {
      name: 'GITHUB_APP_POLL_INTERVAL_MS',
      min: 60_000,
      max: 86_400_000,
      fallback: 0,
    },
    env
  );
}

/** Runs one job. Exported so that a test can call it without a queue. The job carries no data (and no ids). */
export async function processGithubAppJob(job: Pick<Job, 'name'>) {
  // A job left in Redis from when the switch was on must do nothing once it is off
  if (!githubAppSyncFlagEnabled()) return null;
  if (job.name !== GITHUB_APP_JOB_TICK && job.name !== GITHUB_APP_JOB_DAILY)
    throw new UnrecoverableError(
      `github-app-sync: unknown job name ${String(job.name).slice(0, 60)}`
    );
  const deps = await syncDeps();
  const runner = await import('@/app/lib/github-app/sync-runner');
  return job.name === GITHUB_APP_JOB_TICK
    ? runner.runTick(deps)
    : runner.runDaily(deps);
}

type Deps = import('@/app/lib/github-app/deps').SyncDeps;
// One client, signer, limit gate and database client per process (the signer keeps the key it read once)
let shared: Pick<Deps, 'client' | 'signer' | 'gate' | 'db'> | undefined;
// OSV_SYNC_ECOSYSTEMS as the worker started: the same worker runs the OSV sync, so the lockfiles read are the ecosystems
// whose advisories are mirrored (ADR-0032 section 7). Read once, like the rest of the shared state
let syncedEcosystems: readonly string[] | undefined;

/**
 * A tick holds one connection per running sync for its advisory lock (kept alive), and its short transactions and the
 * check use others: SYNC_CONCURRENCY locks + SYNC_CONCURRENCY working connections + the pickup. A pool of their own, so
 * that this job does not wait for (or starve) the batch pool that the retention and re-match jobs share.
 */
const POOL_MAX = 2 * 2 + 2;

async function syncDeps(): Promise<Deps> {
  const appId = process.env['GITHUB_APP_ID'];
  if (!appId) throw new UnrecoverableError('GITHUB_APP_ID is not set');
  const [
    { createPrismaClient },
    { createFileSigner },
    { GithubClient },
    { RateLimitGate },
    check,
    status,
    ecosystems,
  ] = await Promise.all([
    import('@/lib/prisma-client'),
    import('@/app/lib/github-app/app-jwt'),
    import('@/app/lib/github-app/client'),
    import('@/app/lib/github-app/rate-limit'),
    import('@/app/lib/supply-chain/check-service'),
    import('@/app/lib/supply-chain/osv-status'),
    import('@/app/lib/supply-chain/ecosystems'),
  ]);
  syncedEcosystems ??= ecosystems.osvSyncEcosystems();
  const now = () => new Date();
  shared ??= {
    client: new GithubClient(),
    signer: createFileSigner(),
    gate: new RateLimitGate(now),
    db: createPrismaClient({ log: ['error'] }, { max: POOL_MAX }),
  };
  return {
    ...shared,
    appId,
    now,
    check: check.runCheck,
    staleAfterMs: status.staleAfterMs(),
    syncedEcosystems,
    workflowScan: githubAppWorkflowScanEnabled(),
    pollIntervalMs: githubAppPollIntervalMs(),
  };
}

/** GITHUB_APP_WORKFLOW_SCAN_ENABLED=true turns on the workflow check (ADR-0028), for installations that opted in. */
export const githubAppWorkflowScanEnabled = workflowScanFlagEnabled;

let worker: Worker | null = null;

export async function startGithubAppSync(): Promise<void> {
  if (worker) return;
  // A missing App id or key is reported once and nothing is scheduled, instead of a job that fails every minute
  const { appConfigProblem } = await import('@/app/lib/github-app/app-jwt');
  const problem = await appConfigProblem();
  if (problem) {
    logger.error(`github-app-sync not started: ${problem}`);
    return;
  }
  const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
  const manager = getQueueManager();
  // Concurrency 1: a tick syncs its repositories in two lanes itself, and two ticks never overlap
  worker = manager.createWorker(
    GITHUB_APP_SYNC_QUEUE,
    async job => processGithubAppJob(job),
    { concurrency: 1 }
  );
  const jobOptions = {
    removeOnComplete: { count: 20 },
    removeOnFail: { age: 24 * 3600 },
    attempts: 1,
  };
  const queue = manager.getQueue(GITHUB_APP_SYNC_QUEUE);
  // Fixed scheduler ids: a restart or a second worker process does not add a second schedule
  await queue.upsertJobScheduler(
    'github-app-sync-tick',
    { every: GITHUB_APP_TICK_EVERY_MS },
    { name: GITHUB_APP_JOB_TICK, data: {}, opts: jobOptions }
  );
  await queue.upsertJobScheduler(
    'github-app-sync-daily',
    { pattern: GITHUB_APP_DAILY_CRON, tz: 'UTC' },
    { name: GITHUB_APP_JOB_DAILY, data: {}, opts: jobOptions }
  );
  logger.info('github-app-sync worker started', {
    metadata: {
      tickEveryMs: GITHUB_APP_TICK_EVERY_MS,
      pollIntervalMs: githubAppPollIntervalMs(),
    },
  });
}

export async function stopGithubAppSync(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (shared) {
    const db = shared.db;
    shared = undefined;
    await db.$disconnect().catch(() => undefined);
  }
}

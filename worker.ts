/**
 * Standalone Worker Process
 * Runs the crawler workers and scheduler
 */

// Load .env before any other module reads process.env (see lib/load-env.ts)
import './lib/load-env';
// Initialize global logger for emergency compatibility FIRST
import './app/lib/monitoring/globalLogger';
import { crawlerWorker } from './app/api/_lib/workers/crawler-worker';
import { crawlerScheduler } from './app/api/_lib/scheduler/crawler-scheduler';
import { prisma } from './app/lib/prisma';
import {
  endsWithin,
  shutDownOnSignal,
  START_WAIT_MS,
  WORKER_STOP_LIMIT_MS,
} from './app/lib/shutdown';
import {
  osvSyncEnabled,
  startOsvSync,
  stopOsvSync,
} from './app/workers/osv-sync-worker';
import { warnDetectionOff } from './app/workers/_lib/detection-off-warnings';
import {
  startSupplyChainRetention,
  stopSupplyChainRetention,
  supplyChainRetentionEnabled,
} from './app/workers/supply-chain-retention-worker';
import {
  startSupplyChainRematch,
  stopSupplyChainRematch,
  supplyChainRematchEnabled,
} from './app/workers/supply-chain-rematch-worker';
import {
  startUserNotificationRetention,
  stopUserNotificationRetention,
  userNotificationRetentionEnabled,
  warnIfUserNotificationRetentionOff,
} from './app/workers/user-notification-retention-worker';
import {
  auditLogRetentionEnabled,
  startAuditLogRetention,
  stopAuditLogRetention,
  warnIfAuditRetentionOff,
} from './app/workers/audit-log-retention-worker';
import {
  startAcknowledgerRetention,
  stopAcknowledgerRetention,
} from './app/workers/acknowledger-retention-worker';
import {
  sessionRetentionEnabled,
  startSessionRetention,
  stopSessionRetention,
  warnIfSessionRetentionOff,
} from './app/workers/session-retention-worker';
import {
  contactDataRetentionEnabled,
  startContactDataRetention,
  stopContactDataRetention,
  warnIfContactDataRetentionOff,
} from './app/workers/contact-data-retention-worker';
import {
  startSupplyChainNotify,
  stopSupplyChainNotify,
} from './app/workers/supply-chain-notify-worker';
import {
  externalNotifyEnabled,
  startExternalNotify,
  stopExternalNotify,
} from './app/workers/external-notify-worker';
import {
  startVendorIncidentSync,
  stopVendorIncidentSync,
  vendorIncidentEnabled,
} from './app/workers/vendor-incident-worker';
import {
  githubAppSyncEnabled,
  startGithubAppSync,
  stopGithubAppSync,
} from './app/workers/github-app-sync-worker';
import { logger } from './app/lib/monitoring/logger';
import { startHeartbeat } from './app/api/_lib/workers/heartbeat';
import { resolveRedisConnection } from './lib/config/redis.config';
import { productionSettingsProblem } from './lib/config/app-url';
import { assertTlsVerificationEnabled } from './lib/security/tls-policy';

// Load environment variables
import dotenv from 'dotenv';
dotenv.config();

interface WorkerJob {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** Omitted: always on. */
  enabled?: () => boolean;
  /** Logs a warning at startup when the job is off in production (the jobs whose tables grow without a bound). */
  warnIfOff?: () => void;
}

// In start order (stopped in the same order). Every opt-in job deletes rows, reads a secret, or downloads data.
const JOBS: readonly WorkerJob[] = [
  // OSV mirror for the CI dependency check (ADR-0023). Opt-in: the first import downloads every npm record.
  { enabled: osvSyncEnabled, start: startOsvSync, stop: stopOsvSync },
  // Retention of the check data (DB-1). Opt-in: it deletes rows.
  {
    enabled: supplyChainRetentionEnabled,
    start: startSupplyChainRetention,
    stop: stopSupplyChainRetention,
  },
  // Re-match of the advisories of each sync run against the dependency sets in use (ADR-0023 section 5). Opt-in:
  // run `pnpm supply-chain:rollout mark-runs --apply` once before turning it on.
  {
    enabled: supplyChainRematchEnabled,
    start: startSupplyChainRematch,
    stop: stopSupplyChainRematch,
  },
  // Retention of the persisted in-app notifications (PTL-8'). Opt-in: it deletes rows.
  {
    enabled: userNotificationRetentionEnabled,
    start: startUserNotificationRetention,
    stop: stopUserNotificationRetention,
    warnIfOff: warnIfUserNotificationRetentionOff,
  },
  // Retention of audit_logs (LCC-5). Opt-in: it deletes rows (on in production: warnIfOff).
  {
    enabled: auditLogRetentionEnabled,
    start: startAuditLogRetention,
    stop: stopAuditLogRetention,
    warnIfOff: warnIfAuditRetentionOff,
  },
  // Removal of the link between a confirmation and the person (ADR-0023 section 5). The switch of the audit log retention.
  {
    enabled: auditLogRetentionEnabled,
    start: startAcknowledgerRetention,
    stop: stopAcknowledgerRetention,
  },
  // Retention of sessions (ADR-0027). Opt-in: it deletes rows.
  {
    enabled: sessionRetentionEnabled,
    start: startSessionRetention,
    stop: stopSessionRetention,
    warnIfOff: warnIfSessionRetentionOff,
  },
  // Retention of notification_logs and team_invitations (30 days). Opt-in: it deletes rows (on in production: warnIfOff).
  {
    enabled: contactDataRetentionEnabled,
    start: startContactDataRetention,
    stop: stopContactDataRetention,
    warnIfOff: warnIfContactDataRetentionOff,
  },
  // Suspicious-submission notifications of the CI dependency check (ADR-0023, PTL-2'): delivery with retry, and the
  // sweep of the ones that never got a job. On by default; SUPPLY_CHAIN_NOTIFY_QUEUE=off switches it off.
  { start: startSupplyChainNotify, stop: stopSupplyChainNotify },
  // Slack and webhook notifications from the outbox (ADR-0031 section 4). Opt-in (EXTERNAL_NOTIFY_ENABLED).
  {
    enabled: externalNotifyEnabled,
    start: startExternalNotify,
    stop: stopExternalNotify,
  },
  // SaaS vendor incidents (ADR-0024 pillar 2). Opt-in (VENDOR_INCIDENT_JOB_ENABLED); the feed fetch has its own switch.
  {
    enabled: vendorIncidentEnabled,
    start: startVendorIncidentSync,
    stop: stopVendorIncidentSync,
  },
  // GitHub App sync (ADR-0026). Opt-in (GITHUB_APP_SYNC_ENABLED): it reads the App's private key.
  {
    enabled: githubAppSyncEnabled,
    start: startGithubAppSync,
    stop: stopGithubAppSync,
  },
];

async function stopJobs() {
  for (const job of JOBS)
    await job
      .stop()
      .catch(error => logger.error('Failed to stop a job', error as Error));
}

let stopHeartbeat: () => void = () => {};
/** The signal has come: a start that is still going on starts nothing more. */
let stopping = false;

async function startWorker() {
  // Refuse to run with certificate verification off outside development (same check as server.ts)
  try {
    assertTlsVerificationEnabled(process.env);
  } catch (error) {
    logger.error('Refusing to start worker:', error as Error);
    process.exit(1);
  }
  logger.debug('='.repeat(50));
  logger.debug('Ceviora Security Platform - Worker Process');
  logger.debug('='.repeat(50));
  logger.debug(`Environment: ${process.env.NODE_ENV ?? 'development'}`); // Better null safety
  // Not a reason to refuse the start; the operator must see that links and mail are off
  const settingsProblem = productionSettingsProblem('worker');
  if (settingsProblem) logger.error(settingsProblem);
  const redisConnection = resolveRedisConnection();
  logger.debug(`Redis: ${redisConnection.host}:${redisConnection.port}`);
  logger.debug(
    `Database: ${process.env['DATABASE_URL'] ? 'Connected' : 'Not configured'}`
  );
  logger.debug('='.repeat(50));

  try {
    // Start the worker
    await crawlerWorker.start();
    if (stopping) return;

    // Start the scheduler (a no-op when ENABLE_SCHEDULER=false)
    crawlerScheduler.start();

    // The jobs of the table above: each one is on by its own switch (see the comments there)
    for (const job of JOBS) {
      if (stopping) return;
      if (job.enabled?.() ?? true) await job.start();
    }
    if (stopping) return;
    for (const job of JOBS) job.warnIfOff?.();
    warnDetectionOff();

    // Liveness for the container healthcheck (dist/worker-healthcheck.js); started once everything above is up
    stopHeartbeat = startHeartbeat();

    logger.debug('Worker process started successfully');
    logger.debug('Press Ctrl+C to stop');
  } catch (error) {
    logger.error('Failed to start worker:', error as Error);
    if (!stopping) process.exit(1);
  }
}

shutDownOnSignal({
  limitMs: WORKER_STOP_LIMIT_MS,
  stop: async () => {
    stopping = true;
    stopHeartbeat();
    crawlerScheduler.stop();
    // Closes every worker of this process at once, so none takes a new job while another one ends
    await crawlerWorker.stop();
    // A signal during the start: what is being started then is waited for, so that stopJobs() closes it too. Not for
    // long: without Redis a start never ends
    await endsWithin(started, START_WAIT_MS);
    // Closes what each job holds, its worker included
    await stopJobs();
  },
  last: () => prisma.$disconnect(),
});

// Start the worker
const started = startWorker().catch(error => {
  logger.error('Worker crashed:', error as Error);
  process.exit(1);
});

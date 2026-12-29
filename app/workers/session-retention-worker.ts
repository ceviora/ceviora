/**
 * Schedules the retention of `sessions` (ADR-0027, app/lib/auth/session-retention.ts): once a day at 04:07 UTC, apart
 * from the supply-chain (03:17), notification (03:41) and audit log (03:53) retention.
 *
 * Opt-in with SESSION_RETENTION_ENABLED=true (it deletes rows). Started from worker.ts only; importing this file
 * connects to nothing.
 */
import { sessionRetentionEnabled } from '@/app/lib/auth/session-retention';
import { scheduleDailyJob } from './_lib/daily-job';

export const SESSION_RETENTION_QUEUE = 'session-retention';
export const SESSION_RETENTION_CRON = '7 4 * * *';

export { sessionRetentionEnabled };

const job = scheduleDailyJob({
  queue: SESSION_RETENTION_QUEUE,
  schedulerId: 'session-retention-daily',
  cron: SESSION_RETENTION_CRON,
  enabled: sessionRetentionEnabled,
  scheduledMessage: 'Session retention scheduled',
  offInProductionWarning:
    'SESSION_RETENTION_ENABLED is not true: sessions are not being pruned',
  run: async () => {
    // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
    const [{ getBatchPrisma }, { pruneSessions }] = await Promise.all([
      import('@/app/lib/prisma-batch'),
      import('@/app/lib/auth/session-retention'),
    ]);
    return pruneSessions(getBatchPrisma());
  },
});

export const processSessionRetentionJob = job.process;
export const startSessionRetention = job.start;
export const stopSessionRetention = job.stop;

/** In production the sessions grow without a bound while this job is off. Called at startup. */
export const warnIfSessionRetentionOff = job.warnIfOff;

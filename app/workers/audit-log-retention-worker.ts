/**
 * Schedules the retention of `audit_logs` (LCC-5): once a day (03:53 UTC, apart from the supply-chain retention at
 * 03:17 and the notification retention at 03:41).
 *
 * Opt-in with AUDIT_LOG_RETENTION_ENABLED=true (it deletes rows; on in production, worker.ts warns when it is off).
 * AUDIT_LOG_RETENTION_DAYS and AUDIT_LOG_SECURITY_RETENTION_DAYS set the ages (see app/lib/audit/retention.ts).
 * Started from worker.ts only; importing this file connects to nothing.
 */
import { auditLogRetentionEnabled } from '@/app/lib/audit/retention';
import { scheduleDailyJob } from './_lib/daily-job';

export const AUDIT_LOG_RETENTION_QUEUE = 'audit-log-retention';
export const AUDIT_LOG_RETENTION_CRON = '53 3 * * *';

export { auditLogRetentionEnabled };

const job = scheduleDailyJob({
  queue: AUDIT_LOG_RETENTION_QUEUE,
  schedulerId: 'audit-log-retention-daily',
  cron: AUDIT_LOG_RETENTION_CRON,
  enabled: auditLogRetentionEnabled,
  scheduledMessage: 'Audit log retention scheduled',
  offInProductionWarning:
    'AUDIT_LOG_RETENTION_ENABLED is not true: audit_logs is not being pruned, and who confirmed a response is kept without an end',
  run: async () => {
    // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
    const [{ getBatchPrisma }, { pruneAuditLogs }] = await Promise.all([
      import('@/app/lib/prisma-batch'),
      import('@/app/lib/audit/retention'),
    ]);
    return pruneAuditLogs(getBatchPrisma());
  },
});

export const processAuditLogRetentionJob = job.process;
export const startAuditLogRetention = job.start;
export const stopAuditLogRetention = job.stop;

/** In production the audit log grows without a bound while its retention job is off (LCC-5). Called at startup. */
export const warnIfAuditRetentionOff = job.warnIfOff;

/**
 * Schedules the removal of the link between a confirmation and the person who made it (ADR-0023 section 5): once a day
 * (04:13 UTC, apart from the other retention jobs at 03:17, 03:41 and 03:53).
 *
 * It is a part of the audit log retention: the switch is AUDIT_LOG_RETENTION_ENABLED=true and the period is
 * AUDIT_LOG_SECURITY_RETENTION_DAYS (see app/lib/audit/acknowledger-retention.ts). The switch is read again when a job
 * runs, so a job left in Redis does nothing once it is off. Started from worker.ts only; importing this file connects
 * to nothing.
 */
import { auditLogRetentionEnabled } from '@/app/lib/audit/retention';
import { scheduleDailyJob } from './_lib/daily-job';

export const ACKNOWLEDGER_RETENTION_QUEUE = 'acknowledger-retention';
export const ACKNOWLEDGER_RETENTION_CRON = '13 4 * * *';

const job = scheduleDailyJob({
  queue: ACKNOWLEDGER_RETENTION_QUEUE,
  schedulerId: 'acknowledger-retention-daily',
  cron: ACKNOWLEDGER_RETENTION_CRON,
  enabled: auditLogRetentionEnabled,
  scheduledMessage: 'Acknowledger link retention scheduled',
  // The audit log job warns when the switch is off; this one is the same switch
  offInProductionWarning: null,
  run: async () => {
    // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
    const [{ getBatchPrisma }, { unlinkOldAcknowledgers }] = await Promise.all([
      import('@/app/lib/prisma-batch'),
      import('@/app/lib/audit/acknowledger-retention'),
    ]);
    return unlinkOldAcknowledgers(getBatchPrisma(), { now: new Date() });
  },
});

export const processAcknowledgerRetentionJob = job.process;
export const startAcknowledgerRetention = job.start;
export const stopAcknowledgerRetention = job.stop;

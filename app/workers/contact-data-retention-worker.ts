/**
 * Schedules the retention of the contact data (`notification_logs`, `team_invitations`; app/lib/teams/
 * contact-data-retention.ts): once a day at 04:29 UTC, apart from the supply-chain (03:17), notification (03:41), audit
 * log (03:53) and session (04:07) retention.
 *
 * Opt-in with CONTACT_DATA_RETENTION_ENABLED=true (it deletes rows; on in production, worker.ts warns when it is off).
 * Started from worker.ts only; importing this file connects to nothing.
 */
import { contactDataRetentionEnabled } from '@/app/lib/teams/contact-data-retention';
import { scheduleDailyJob } from './_lib/daily-job';

export const CONTACT_DATA_RETENTION_QUEUE = 'contact-data-retention';
export const CONTACT_DATA_RETENTION_CRON = '29 4 * * *';

export { contactDataRetentionEnabled };

const job = scheduleDailyJob({
  queue: CONTACT_DATA_RETENTION_QUEUE,
  schedulerId: 'contact-data-retention-daily',
  cron: CONTACT_DATA_RETENTION_CRON,
  enabled: contactDataRetentionEnabled,
  scheduledMessage: 'Contact data retention scheduled',
  offInProductionWarning:
    'CONTACT_DATA_RETENTION_ENABLED is not true: notification_logs and team_invitations are not being pruned',
  run: async () => {
    // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
    const [{ getBatchPrisma }, { pruneContactData }] = await Promise.all([
      import('@/app/lib/prisma-batch'),
      import('@/app/lib/teams/contact-data-retention'),
    ]);
    return pruneContactData(getBatchPrisma());
  },
});

export const processContactDataRetentionJob = job.process;
export const startContactDataRetention = job.start;
export const stopContactDataRetention = job.stop;

/** In production the delivery log and the invitations grow without a bound while this job is off. Called at startup. */
export const warnIfContactDataRetentionOff = job.warnIfOff;

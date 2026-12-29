/**
 * Schedules the retention of `user_notifications` (PTL-8' / PTL-7): one BullMQ worker with concurrency 1 and a Job
 * Scheduler that runs once a day (03:41 UTC, apart from the supply-chain retention at 03:17).
 *
 * Opt-in with USER_NOTIFICATION_RETENTION_ENABLED=true (it deletes rows; on in production, worker.ts warns when it is
 * off: docs/operator-privacy.md promises the retention). Started from worker.ts only; importing this
 * file connects to nothing.
 */
import { userNotificationRetentionEnabled } from '@/app/lib/notifications/retention';
import { scheduleDailyJob } from './_lib/daily-job';

export const USER_NOTIFICATION_RETENTION_QUEUE = 'user-notification-retention';
export const USER_NOTIFICATION_RETENTION_CRON = '41 3 * * *';

export { userNotificationRetentionEnabled };

const job = scheduleDailyJob({
  queue: USER_NOTIFICATION_RETENTION_QUEUE,
  schedulerId: 'user-notification-retention-daily',
  cron: USER_NOTIFICATION_RETENTION_CRON,
  enabled: userNotificationRetentionEnabled,
  scheduledMessage: 'User notification retention scheduled',
  offInProductionWarning:
    'USER_NOTIFICATION_RETENTION_ENABLED is not true: user_notifications is not being pruned',
  run: async () => {
    // The batch client (long statement_timeout): the shared API client cancels a statement after 15 s
    const [{ getBatchPrisma }, { pruneUserNotifications }] = await Promise.all([
      import('@/app/lib/prisma-batch'),
      import('@/app/lib/notifications/retention'),
    ]);
    return pruneUserNotifications(getBatchPrisma());
  },
});

export const processUserNotificationRetentionJob = job.process;
export const startUserNotificationRetention = job.start;
export const stopUserNotificationRetention = job.stop;

/** In production the in-app notifications grow without a bound while this job is off. Called at startup. */
export const warnIfUserNotificationRetentionOff = job.warnIfOff;

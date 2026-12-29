/**
 * PTL-8' / PTL-7: retention of `user_notifications`, generic for every type. A notification goes when it was read more
 * than READ_RETENTION_MS ago, or was created more than MAX_AGE_RETENTION_MS ago (read or not: an alert nobody opened in
 * half a year is not going to be opened).
 *
 * Its own job and its own switch (`USER_NOTIFICATION_RETENTION_ENABLED`, see the worker), not a phase of the
 * supply-chain retention: that one is the lifecycle of the CI check data and is on or off with it, while this table
 * holds the notifications of every source. The batching follows the same rules: `deleteInBatches` (a materialized, bounded SELECT by id that skips
 * rows another run has locked, a DELETE that repeats the conditions, at most MAX_BATCHES per run).
 *
 * No index starts with readAt or createdAt alone (the table's indexes begin with userId), so each batch scans. That is
 * fine up to roughly a million rows; beyond that, add an index on createdAt / readAt (tracked: PTL-7).
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { deleteInBatches } from '@/app/lib/db/delete-in-batches';

const DAY_MS = 24 * 60 * 60 * 1000;
export const READ_RETENTION_MS = 90 * DAY_MS;
export const MAX_AGE_RETENTION_MS = 180 * DAY_MS;
export const BATCH_SIZE = 1000;
export const MAX_BATCHES = 200;

export function userNotificationRetentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['USER_NOTIFICATION_RETENTION_ENABLED'] === 'true';
}

export interface NotificationRetentionResult {
  deleted: number;
  /** Stopped at MAX_BATCHES with rows left (the next run continues). */
  truncated: boolean;
}

export async function pruneUserNotifications(
  db: PrismaClient,
  options: { now?: Date; batchSize?: number; maxBatches?: number } = {}
): Promise<NotificationRetentionResult> {
  const now = options.now ?? new Date();
  const batch = Math.max(1, options.batchSize ?? BATCH_SIZE);
  const max = Math.max(1, options.maxBatches ?? MAX_BATCHES);
  const readCutoff = new Date(now.getTime() - READ_RETENTION_MS);
  const createdCutoff = new Date(now.getTime() - MAX_AGE_RETENTION_MS);
  // The condition is shared by the SELECT and the DELETE, so the two cannot drift apart
  const expired = (alias: string) => {
    const a = Prisma.raw(alias);
    return Prisma.sql`((${a}."readAt" IS NOT NULL AND ${a}."readAt" < ${readCutoff}) OR ${a}."createdAt" < ${createdCutoff})`;
  };

  return deleteInBatches(db, {
    table: 'user_notifications',
    expired,
    batchSize: batch,
    maxBatches: max,
    label: 'User notification retention',
  });
}

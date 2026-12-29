/**
 * Retention of `sessions` (ADR-0027): every login adds a row, so a row has an end of life. It goes 30 days after it
 * expired (`expiresAt`, the absolute end of its refresh token) or after it was revoked (`revokedAt`), whichever is
 * first. Nothing reads such a row back: a token of it is already refused. The 30 days leave room to look at a reuse
 * after the fact. Its own switch (SESSION_RETENTION_ENABLED, opt-in like the other retention jobs: it deletes rows).
 * Batching is `deleteInBatches`.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { deleteInBatches } from '@/app/lib/db/delete-in-batches';

export const SESSION_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function sessionRetentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['SESSION_RETENTION_ENABLED'] === 'true';
}

/** The condition of an expired row for the alias (the SELECT and the DELETE of deleteInBatches use different ones). */
export function expiredSessionRows(alias: string, now: Date): Prisma.Sql {
  const a = Prisma.raw(alias);
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * DAY_MS);
  return Prisma.sql`(${a}."expiresAt" < ${cutoff} OR (${a}."revokedAt" IS NOT NULL AND ${a}."revokedAt" < ${cutoff}))`;
}

export async function pruneSessions(
  db: Pick<PrismaClient, '$executeRaw'>,
  options: { now?: Date; batchSize?: number; maxBatches?: number } = {}
) {
  const now = options.now ?? new Date();
  return deleteInBatches(db, {
    table: 'sessions',
    expired: alias => expiredSessionRows(alias, now),
    ...(options.batchSize !== undefined && { batchSize: options.batchSize }),
    ...(options.maxBatches !== undefined && { maxBatches: options.maxBatches }),
    label: 'Session retention',
  });
}

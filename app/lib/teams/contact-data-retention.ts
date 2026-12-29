/**
 * Retention of the contact data that nothing reads back (LCC): the delivery log of the notifications
 * (`notification_logs`: a recipient address and a rendered message per send) and the finished or long-expired team
 * invitations (`team_invitations`: the invitee's email). Both go after 30 days. Opt-in like the other retention jobs
 * (it deletes rows), on in production (worker.ts warns when it is off). The ages are constants, not settings.
 * Batching is `deleteInBatches`; `now` is passed in.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { Gauge } from 'prom-client';
import { deleteInBatches } from '@/app/lib/db/delete-in-batches';
import { logger } from '@/app/lib/monitoring/logger';
import { errorCode } from '@/app/lib/monitoring/error-code';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';
import { isLockTimeoutError, isStatementTimeoutError } from '@/lib/db-errors';

export const CONTACT_DATA_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function contactDataRetentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['CONTACT_DATA_RETENTION_ENABLED'] === 'true';
}

const cutoffOf = (now: Date): Date =>
  new Date(now.getTime() - CONTACT_DATA_RETENTION_DAYS * DAY_MS);

/** A delivery log row older than 30 days. */
export function expiredNotificationLogs(alias: string, now: Date): Prisma.Sql {
  return Prisma.sql`${Prisma.raw(alias)}."createdAt" < ${cutoffOf(now)}`;
}

/**
 * An invitation that is over goes 30 days after it ended: an accepted, declined or cancelled one 30 days after its last
 * change; a PENDING or EXPIRED one 30 days after it ran out (a PENDING row past its expiry is dead too: nobody can
 * accept it, and the app never marks a row EXPIRED; an EXPIRED row, should one exist, is dated by the expiry, not by
 * the moment it was marked).
 */
export function expiredTeamInvitations(alias: string, now: Date): Prisma.Sql {
  const a = Prisma.raw(alias);
  const cutoff = cutoffOf(now);
  return Prisma.sql`((${a}.status IN ('ACCEPTED', 'DECLINED', 'CANCELLED') AND ${a}."updatedAt" < ${cutoff}) OR (${a}.status IN ('PENDING', 'EXPIRED') AND ${a}."expiresAt" < ${cutoff}))`;
}

export type ContactDataRetentionResult = Record<
  'notificationLogs' | 'teamInvitations',
  { deleted: number; truncated: boolean }
>;

/**
 * The moment a row's 30 days run from (the same columns as the conditions above): for the gauge, which counts the days
 * since the oldest row that is still there came due.
 */
const logReference = (alias: string): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(alias)}."createdAt"`;
const invitationReference = (alias: string): Prisma.Sql => {
  const a = Prisma.raw(alias);
  return Prisma.sql`CASE WHEN ${a}.status IN ('PENDING', 'EXPIRED') THEN ${a}."expiresAt" ELSE ${a}."updatedAt" END`;
};

const TABLES = [
  [
    'notificationLogs',
    'notification_logs',
    expiredNotificationLogs,
    logReference,
  ],
  [
    'teamInvitations',
    'team_invitations',
    expiredTeamInvitations,
    invitationReference,
  ],
] as const;

export type FailureKind = 'statement_timeout' | 'lock_timeout' | 'other';

/** What kind of failure a retention statement had (the Prisma code of a raw statement is always P2010). */
export function failureKind(error: unknown): FailureKind {
  if (isStatementTimeoutError(error)) return 'statement_timeout';
  if (isLockTimeoutError(error)) return 'lock_timeout';
  return 'other';
}

/** The batch limits that were given (a key that was left out is not sent on, so the defaults of deleteInBatches apply). */
function limitsOf(options: { batchSize?: number; maxBatches?: number }) {
  return {
    ...(options.batchSize !== undefined && { batchSize: options.batchSize }),
    ...(options.maxBatches !== undefined && { maxBatches: options.maxBatches }),
  };
}

/**
 * Both tables in turn. One failing does not stop the other; the first error is thrown at the end (so the job is
 * recorded as failed, and what was deleted stays deleted).
 */
export async function pruneContactData(
  db: Pick<PrismaClient, '$executeRaw'>,
  options: { now?: Date; batchSize?: number; maxBatches?: number } = {}
): Promise<ContactDataRetentionResult> {
  const now = options.now ?? new Date();
  const result = {} as ContactDataRetentionResult;
  let failure: unknown;
  for (const [key, table, expired] of TABLES) {
    try {
      result[key] = await deleteInBatches(db, {
        table,
        expired: alias => expired(alias, now),
        ...limitsOf(options),
        label: `Contact data retention (${table})`,
      });
    } catch (error) {
      // The Prisma error code and the kind of failure only (a message can quote the statement). Every raw statement
      // that fails reports P2010, so `kind` tells a timeout from the rest; it is left out for `other`.
      const code = errorCode(error);
      const kind = failureKind(error);
      logger.error(`Contact data retention of ${table} failed`, {
        metadata: {
          table,
          ...(kind !== 'other' && { kind }),
          ...(code && { code }),
        },
      });
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

const metric = registeredMetric;

/** Read from the tables at scrape time (the job runs in the worker, which is not scraped). */
export const contactDataOverdueAge = metric(
  'ceviora_contact_data_overdue_oldest_age_days',
  () =>
    new Gauge({
      name: 'ceviora_contact_data_overdue_oldest_age_days',
      help: 'Days since the oldest contact-data row that is past its retention came due (0 when none), by table: grows while the retention job is off or failing',
      labelNames: ['table'],
      registers: [metricsRegistry],
    })
);

/** Days since the oldest row still there came due: the age of its reference moment minus the retention. */
export async function refreshContactDataMetrics(
  db: Pick<PrismaClient, '$queryRaw'>,
  now: Date = new Date()
): Promise<void> {
  // one table failing must not leave the other one's value stale (the same rule as pruneContactData)
  let failure: unknown;
  for (const [, table, expired, reference] of TABLES) {
    try {
      const rows = await db.$queryRaw<Array<{ oldest: Date | null }>>(
        Prisma.sql`SELECT MIN(${reference('a')}) AS oldest FROM ${Prisma.raw(table)} a WHERE ${expired('a', now)}`
      );
      const oldest = rows[0]?.oldest;
      contactDataOverdueAge.set(
        { table },
        oldest
          ? Math.max(
              0,
              (now.getTime() - oldest.getTime()) / DAY_MS -
                CONTACT_DATA_RETENTION_DAYS
            )
          : 0
      );
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

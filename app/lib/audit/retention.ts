/**
 * LCC-5: retention of `audit_logs`. Every row has an end of life; none is kept forever.
 *
 * - Short (AUDIT_LOG_RETENTION_DAYS, default 90, from 90 to 3650): only the rows named in
 *   `SHORT_RETENTION_ACTIONS`, operational rows that are of no use after their window (delivery state, lockout
 *   counters, the H2 milestones of the GitHub App).
 * - Long (AUDIT_LOG_SECURITY_RETENTION_DAYS, default 365, from the short value to 3650): every other row (sign-in and
 *   permission events, administration, SECURITY_*, and any action added later). A new action is therefore kept long
 *   until someone decides it can go sooner: the list is an allowlist, and a mistake keeps data, never loses it.
 *
 * Its own job and switch (AUDIT_LOG_RETENTION_ENABLED, opt-in like the other retention jobs: it deletes rows; on in
 * production). The batching is `deleteInBatches`. `audit_logs."createdAt"` has an index.
 *
 * A value outside its range is rounded to the nearest end (not reset to the default) and reported once with a warning.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { Gauge } from 'prom-client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { deleteInBatches } from '@/app/lib/db/delete-in-batches';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Not shorter than any window that reads these rows back: the delivery records are looked at for 90 days
 * (EXPIRY_LOOKBACK_MS in vendors/notify.ts), a vendor notice for 14 days (NOTICE_MAX_AGE_MS), and a lockout counter
 * for 24 hours (accountLockout.ts). A test keeps MIN_RETENTION_DAYS above all of them.
 */
export const MIN_RETENTION_DAYS = 90;
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_SECURITY_RETENTION_DAYS = 365;
export const MAX_RETENTION_DAYS = 3650;
export {
  DEFAULT_BATCH_SIZE as BATCH_SIZE,
  DEFAULT_MAX_BATCHES as MAX_BATCHES,
} from '@/app/lib/db/delete-in-batches';

/**
 * The actions that may go after the short retention. Literals, so that this module imports nothing heavy; a test keeps
 * each one equal to the constant of the code that writes it. When in doubt, leave an action out (it is kept long).
 */
export const SHORT_RETENTION_ACTIONS: readonly string[] = [
  // delivery state of notifications
  'vendor.incident.notice',
  'supply_chain.submission.suspicious',
  'supply_chain.finding.email_failed',
  // login attempt counters (24 hours)
  'LOCKOUT_STATE',
  // H2 milestones of the GitHub App (ADR-0026 section 8)
  ...Object.values(GITHUB_AUDIT_ACTIONS),
];

export function auditLogRetentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['AUDIT_LOG_RETENTION_ENABLED'] === 'true';
}

const warned = new Set<string>();
function warnOnce(key: string, message: string, metadata: object) {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn(message, { metadata });
}

/**
 * `value` rounded into [min, max]. Not a finite number (NaN, Infinity, undefined) is the fallback. Fractions go down.
 */
export function clampDays(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
  name = 'retention days'
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const days = Math.floor(value);
  if (days < min || days > max) {
    const rounded = days < min ? min : max;
    warnOnce(
      `${name}:${days}`,
      `Audit log ${name} out of range, using the nearest limit`,
      { name, value: days, min, max, used: rounded }
    );
    return rounded;
  }
  return days;
}

function envNumber(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  // An integer (a leading minus is a number below the minimum, so it rounds up); anything else is "not set"
  return text && /^-?\d+$/.test(text) ? Number(text) : undefined;
}

export interface AuditRetentionDays {
  days: number;
  securityDays: number;
}

/** Both periods, validated: the long one is never shorter than the short one. */
export function resolveRetentionDays(
  input: { days?: number; securityDays?: number } = {},
  env: NodeJS.ProcessEnv = process.env
): AuditRetentionDays {
  const days = clampDays(
    input.days ?? envNumber(env['AUDIT_LOG_RETENTION_DAYS']),
    MIN_RETENTION_DAYS,
    MAX_RETENTION_DAYS,
    DEFAULT_RETENTION_DAYS,
    'AUDIT_LOG_RETENTION_DAYS'
  );
  const securityDays = clampDays(
    input.securityDays ?? envNumber(env['AUDIT_LOG_SECURITY_RETENTION_DAYS']),
    days,
    MAX_RETENTION_DAYS,
    Math.max(DEFAULT_SECURITY_RETENTION_DAYS, days),
    'AUDIT_LOG_SECURITY_RETENTION_DAYS'
  );
  return { days, securityDays };
}

/** Kept for callers that only need the short period (the inbox milestone). */
export function auditLogRetentionDays(
  env: NodeJS.ProcessEnv = process.env
): number {
  return resolveRetentionDays({}, env).days;
}

/** The condition of an expired row for the alias, shared by the SELECT, the DELETE and the gauge. */
export function expiredAuditRows(
  alias: string,
  now: Date,
  { days, securityDays }: AuditRetentionDays
): Prisma.Sql {
  const a = Prisma.raw(alias);
  const short = new Date(now.getTime() - days * DAY_MS);
  const long = new Date(now.getTime() - securityDays * DAY_MS);
  const actions = [...SHORT_RETENTION_ACTIONS];
  return Prisma.sql`((${a}.action = ANY(${actions}::text[]) AND ${a}."createdAt" < ${short})
    OR (${a}.action <> ALL(${actions}::text[]) AND ${a}."createdAt" < ${long}))`;
}

export interface AuditRetentionResult {
  deleted: number;
  /** Stopped at MAX_BATCHES with rows left (the next run continues). */
  truncated: boolean;
}

export async function pruneAuditLogs(
  db: Pick<PrismaClient, '$executeRaw'>,
  options: {
    now?: Date;
    retentionDays?: number;
    securityRetentionDays?: number;
    batchSize?: number;
    maxBatches?: number;
  } = {}
): Promise<AuditRetentionResult> {
  const now = options.now ?? new Date();
  const periods = resolveRetentionDays({
    ...(options.retentionDays !== undefined && { days: options.retentionDays }),
    ...(options.securityRetentionDays !== undefined && {
      securityDays: options.securityRetentionDays,
    }),
  });
  return deleteInBatches(db, {
    table: 'audit_logs',
    expired: alias => expiredAuditRows(alias, now, periods),
    ...(options.batchSize !== undefined && { batchSize: options.batchSize }),
    ...(options.maxBatches !== undefined && {
      maxBatches: options.maxBatches,
    }),
    label: 'Audit log retention',
  });
}

const metric = registeredMetric;

/**
 * Read from `audit_logs` at scrape time (the job runs in the worker, which is not scraped). The days past the row's own
 * retention (short or long), not the row's age: a healthy daily job leaves rows a day or so past, so the alert at 3 days
 * only fires when the job is off, failing or too slow.
 */
export const auditLogOverdueAge = metric(
  'ceviora_audit_log_overdue_oldest_age_days',
  () =>
    new Gauge({
      name: 'ceviora_audit_log_overdue_oldest_age_days',
      help: 'Days since the audit log row that is furthest past its retention came due (0 when none): grows while the retention job is off or failing',
      registers: [metricsRegistry],
    })
);

export async function refreshAuditRetentionMetrics(
  db: Pick<PrismaClient, '$queryRaw'>,
  now: Date = new Date()
): Promise<void> {
  const periods = resolveRetentionDays();
  const actions = [...SHORT_RETENTION_ACTIONS];
  // the same condition as the delete; the oldest row of each retention, since each is measured against its own period
  const rows = await db.$queryRaw<
    Array<{ oldestShort: Date | null; oldestLong: Date | null }>
  >(
    Prisma.sql`SELECT MIN(a."createdAt") FILTER (WHERE a.action = ANY(${actions}::text[])) AS "oldestShort",
      MIN(a."createdAt") FILTER (WHERE a.action <> ALL(${actions}::text[])) AS "oldestLong"
      FROM audit_logs a WHERE ${expiredAuditRows('a', now, periods)}`
  );
  const pastDue = (oldest: Date | null | undefined, days: number) =>
    oldest ? (now.getTime() - oldest.getTime()) / DAY_MS - days : 0;
  auditLogOverdueAge.set(
    Math.max(
      0,
      pastDue(rows[0]?.oldestShort, periods.days),
      pastDue(rows[0]?.oldestLong, periods.securityDays)
    )
  );
}

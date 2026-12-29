/**
 * DLQ replay of the `supply-chain-notify` queue (ADR-0023, runbook `docs/runbooks/supply-chain-notify-dlq.md`).
 *
 * A failed job is replayed only when the audit row it names still needs the notification and a replay cannot overlap
 * the retry of a later detection. The decision reads the row (the source of truth), never the job.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { SWEEP_HORIZON_MS } from './suspicious-delivery';
import { SUSPICIOUS_ACTION } from './suspicious';

export type ReplayVerdict =
  | 'replay'
  | 'no-row'
  | 'not-notify'
  | 'delivered'
  | 'superseded'
  | 'expired'
  | 'stale'
  | 'newer-detection';

export interface Classified {
  verdict: ReplayVerdict;
  reason: string;
  /** (project, kind, scope) and the row's time: set for a row that can be replayed, to keep only the latest per key. */
  key?: string;
  createdAt?: Date;
  auditId?: string;
}

interface RowDetails {
  projectId?: unknown;
  kind?: unknown;
  scope?: unknown;
  notify?: unknown;
  delivered?: unknown;
  deliveryFailed?: unknown;
  superseded?: unknown;
  expired?: unknown;
}

/**
 * - `not-notify`: a detection that was suppressed (nothing to deliver).
 * - `delivered`: nothing to send (the job can be removed).
 * - `superseded` / `expired`: a later notification reached the team, or the alert was closed after 24 hours; a person
 *   decides about an old alert, so it is not replayed by this tool.
 * - `stale`: the row is older than the sweep horizon (24 hours) even if nothing closed it yet: same, a person decides.
 * - `newer-detection`: a later detection of the same (project, kind, scope) exists that is not itself failed: its
 *   retry sends the failed targets of this one, and a replay would send them twice.
 * - `replay`: the row is still open or failed, and nothing newer covers it.
 */
export async function classifyFailedJob(
  db: Pick<PrismaClient, 'auditLog'>,
  auditId: unknown,
  now: Date = new Date()
): Promise<Classified> {
  if (typeof auditId !== 'string' || auditId.length === 0)
    return { verdict: 'no-row', reason: 'the job has no audit id' };
  const row = await db.auditLog.findUnique({ where: { id: auditId } });
  if (!row || row.action !== SUSPICIOUS_ACTION)
    return { verdict: 'no-row', reason: 'no such suspicious audit row' };
  const d = (row.details ?? {}) as RowDetails;
  if (d.notify !== true)
    return {
      verdict: 'not-notify',
      reason: 'a suppressed detection: nothing to deliver',
    };
  if (d.delivered === true)
    return { verdict: 'delivered', reason: 'the row is already delivered' };
  if (d.superseded === true)
    return {
      verdict: 'superseded',
      reason: 'a later notification of the key reached the team',
    };
  if (d.expired === true)
    return {
      verdict: 'expired',
      reason: 'closed after 24 hours undelivered; a person decides',
    };
  if (row.createdAt.getTime() < now.getTime() - SWEEP_HORIZON_MS)
    return {
      verdict: 'stale',
      reason: 'older than 24 hours; a person decides',
    };
  if (
    typeof d.projectId !== 'string' ||
    typeof d.kind !== 'string' ||
    typeof d.scope !== 'string'
  )
    return { verdict: 'no-row', reason: 'the row is malformed' };
  const newer = await db.auditLog.findMany({
    where: {
      action: SUSPICIOUS_ACTION,
      resourceId: d.projectId,
      createdAt: {
        gt: row.createdAt,
        lte: new Date(row.createdAt.getTime() + SWEEP_HORIZON_MS),
      },
      AND: [
        { details: { path: ['kind'], equals: d.kind } },
        { details: { path: ['scope'], equals: d.scope } },
        { details: { path: ['notify'], equals: true } },
      ],
    },
    select: { details: true },
    take: 20,
  });
  const covering = newer.some(
    n => (n.details as RowDetails | null)?.deliveryFailed !== true
  );
  if (covering)
    return {
      verdict: 'newer-detection',
      reason:
        'a later detection of the same key is delivered or being delivered',
    };
  return {
    verdict: 'replay',
    reason: 'the row still needs the notification',
    key: `${d.projectId}|${d.kind}|${d.scope}`,
    createdAt: row.createdAt,
    auditId,
  };
}

/**
 * Puts a failed row back in flight before its job is retried: a row left `deliveryFailed` is read by the next
 * detection of the key as "retry these targets", which would send them while the replay does too. Only a failed row
 * that is neither superseded nor expired is changed. Returns whether a row was changed.
 */
export async function reopenForReplay(
  db: PrismaClient,
  auditId: string
): Promise<boolean> {
  const changed = await db.$executeRaw`
    UPDATE audit_logs SET details = details || '{"deliveryFailed": false, "failedTargets": []}'::jsonb
    WHERE id = ${auditId} AND action = ${SUSPICIOUS_ACTION}
      AND details->>'deliveryFailed' = 'true'
      AND COALESCE(details->>'superseded', 'false') <> 'true'
      AND COALESCE(details->>'expired', 'false') <> 'true'
      AND COALESCE(details->>'delivered', 'false') <> 'true'`;
  return changed > 0;
}

export interface ReplayJob {
  id?: string;
  name: string;
  data?: { auditId?: unknown };
  attemptsMade: number;
  failedReason?: string;
  retry(
    state: 'failed',
    opts: { resetAttemptsMade: boolean }
  ): Promise<unknown>;
}
export interface ReplayQueue {
  getFailed(start: number, end: number): Promise<ReplayJob[]>;
  getJob(
    id: string
  ): Promise<(ReplayJob & { isFailed(): Promise<boolean> }) | undefined>;
}

export interface ReplayResult {
  jobId: string;
  attemptsMade: number;
  failedReason: string;
  verdict: ReplayVerdict | 'not-failed';
  reason: string;
  outcome: 'listed' | 'replayed' | 'replay-failed' | 'skipped';
  error?: string;
}

export const REPLAY_LIST_LIMIT = 200;

/**
 * Classifies every failed job first, keeps only the latest `replay` row of each (project, kind, scope) (an older one
 * becomes `newer-detection`: the latest one's delivery covers it), and with `apply` replays those: the row is put back
 * in flight, then the job is retried with `resetAttemptsMade: true`. Without `apply` nothing is changed.
 */
export async function runReplay(
  queue: ReplayQueue,
  db: PrismaClient,
  opts: { apply: boolean; onlyJob?: string; now?: Date }
): Promise<ReplayResult[]> {
  const now = opts.now ?? new Date();
  let jobs: ReplayJob[];
  const results: ReplayResult[] = [];
  if (opts.onlyJob) {
    const job = await queue.getJob(opts.onlyJob);
    if (!job || !(await job.isFailed())) {
      return [
        {
          jobId: opts.onlyJob,
          attemptsMade: job?.attemptsMade ?? 0,
          failedReason: '',
          verdict: 'not-failed',
          reason: 'no such job, or it is not in the failed state',
          outcome: 'skipped',
        },
      ];
    }
    jobs = [job];
  } else {
    jobs = await queue.getFailed(0, REPLAY_LIST_LIMIT - 1);
  }

  const classified = await Promise.all(
    jobs.map(async job => ({
      job,
      c: await classifyFailedJob(db, job.data?.auditId, now),
    }))
  );
  const latest = new Map<string, { auditId: string; createdAt: Date }>();
  for (const { c } of classified) {
    if (c.verdict !== 'replay' || !c.key || !c.createdAt || !c.auditId)
      continue;
    const cur = latest.get(c.key);
    if (
      !cur ||
      c.createdAt > cur.createdAt ||
      (c.createdAt.getTime() === cur.createdAt.getTime() &&
        c.auditId > cur.auditId)
    )
      latest.set(c.key, { auditId: c.auditId, createdAt: c.createdAt });
  }

  for (const { job, c } of classified) {
    const base = {
      jobId: String(job.id ?? ''),
      attemptsMade: job.attemptsMade,
      failedReason: (job.failedReason ?? '').slice(0, 120),
    };
    let { verdict, reason } = c;
    if (
      verdict === 'replay' &&
      c.key &&
      latest.get(c.key)?.auditId !== c.auditId
    ) {
      verdict = 'newer-detection';
      reason =
        'a newer failed row of the same key is replayed in this run and covers this one';
    }
    if (verdict !== 'replay') {
      results.push({ ...base, verdict, reason, outcome: 'skipped' });
      continue;
    }
    if (!opts.apply) {
      results.push({ ...base, verdict, reason, outcome: 'listed' });
      continue;
    }
    try {
      await reopenForReplay(db, c.auditId!);
      await job.retry('failed', { resetAttemptsMade: true });
      results.push({ ...base, verdict, reason, outcome: 'replayed' });
    } catch (error) {
      results.push({
        ...base,
        verdict,
        reason,
        outcome: 'replay-failed',
        error: (error as Error).message.slice(0, 200),
      });
    }
  }
  return results;
}

/**
 * Prometheus metrics of the CI dependency check (ADR-0023, PTL-5).
 *
 * Every label takes a value from a fixed set (the helpers below map anything else to a catch-all), so projectId, ref
 * and token can never become a label and the series count stays bounded.
 */
import { Counter, Gauge, Histogram } from 'prom-client';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { Prisma } from '@/lib/generated/prisma/client';
import {
  ELIGIBLE_REPOSITORY_FROM,
  ELIGIBLE_REPOSITORY_WHERE,
  LISTABLE_INSTALLATION,
  workflowScanFlagEnabled,
} from '@/app/lib/github-app/eligibility';
import {
  SyncStatusSchema,
  WorkflowScanStatusSchema,
  ERROR_RETRY_AFTER_MS,
} from '@/app/lib/github-app/sync-status';
import { ECOSYSTEMS, ecosystemByKey, type EcosystemKey } from './ecosystems';
import { latestSuccessByEcosystem } from './osv-sync';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

export const CI_CHECK_RESULTS = [
  'ok',
  'unauthorized',
  'rate_limited',
  'capacity',
  'too_large',
  'timeout',
  'invalid',
  'ref_limit',
  'ecosystem_mismatch',
  'error',
] as const;
export type CiCheckResult = (typeof CI_CHECK_RESULTS)[number];

/** The verdict statuses of the contract, or `none` when the request ended without a verdict. */
export const CI_CHECK_STATUSES = [
  'compromised',
  'stale',
  'unknown',
  'vulnerable',
  'clean',
  'none',
] as const;
export type CiCheckStatus = (typeof CI_CHECK_STATUSES)[number];

/** Why a check was refused before it touched the database. */
export const CI_CHECK_REJECT_REASONS = ['concurrency'] as const;
export type CiCheckRejectReason = (typeof CI_CHECK_REJECT_REASONS)[number];

export const SUSPICIOUS_KINDS = ['components-dropped', 'new-ref'] as const;
export type SuspiciousKind = (typeof SUSPICIOUS_KINDS)[number];

/** `running` is left out: a run in progress is not an outcome. */
export const OSV_SYNC_STATUSES = [
  'succeeded',
  'partial',
  'failed',
  'skipped',
] as const;

/** What the retention job deletes (DB-1). Findings are not deleted by age, so they have no kind. */
export const RETENTION_KINDS = [
  'ref_heads',
  'snapshots',
  'component_sets',
  'osv_sync_runs',
] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];

/**
 * `queue` is the hand-over to the queue (the job could not be added, or the queue is switched off); `expired` is a
 * notification that was still undelivered when the sweep's horizon passed.
 */
export const NOTIFICATION_CHANNELS = [
  'email',
  'in_app',
  'internal',
  'queue',
  'expired',
] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

const pick = <T extends string>(
  allowed: readonly T[],
  value: string,
  fallback: T
): T =>
  (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

/**
 * The registry is shared and a module can be evaluated twice (tests that reset modules, hot reload): an existing metric
 * is reused instead of registering the name again, which prom-client rejects.
 */
const metric = registeredMetric;

export const ciCheckTotal = metric(
  'ceviora_ci_check_total',
  () =>
    new Counter({
      name: 'ceviora_ci_check_total',
      help: 'CI dependency checks by outcome (result) and verdict status',
      labelNames: ['result', 'status'],
      registers: [metricsRegistry],
    })
);

/**
 * The same outcomes per ecosystem of the request's lockfile (ADR-0032): a PyPI check that fails (stale, unknown, 503)
 * is told apart from npm without reading the logs. A separate counter, so the series of ceviora_ci_check_total stay.
 */
export const ciCheckByEcosystem = metric(
  'ceviora_ci_check_ecosystem_total',
  () =>
    new Counter({
      name: 'ceviora_ci_check_ecosystem_total',
      help: 'CI dependency checks with a valid request, by the ecosystem of the lockfile, outcome (result) and verdict status',
      labelNames: ['ecosystem', 'result', 'status'],
      registers: [metricsRegistry],
    })
);

/** Which limit of one match was reached (ADR-0023 section 7), and where: a CI check, or a project in a re-match. */
export const MATCH_LIMITS_REACHED = ['evaluations', 'findings'] as const;
export const MATCH_LIMIT_SCOPES = ['check', 'rematch'] as const;

export const matchLimited = metric(
  'ceviora_ci_check_match_limited_total',
  () =>
    new Counter({
      name: 'ceviora_ci_check_match_limited_total',
      help: 'Matches that reached a limit of one match and left advisories out, by ecosystem, limit and scope',
      labelNames: ['ecosystem', 'limit', 'scope'],
      registers: [metricsRegistry],
    })
);

/** A check whose `paths` was not valid: it was checked, and stored without where the packages come from (ADR-0033). */
const pathsDropped = metric(
  'ceviora_ci_check_paths_dropped_total',
  () =>
    new Counter({
      name: 'ceviora_ci_check_paths_dropped_total',
      help: 'Checks whose paths (where packages come from) were not valid and were left out, by ecosystem',
      labelNames: ['ecosystem'],
      registers: [metricsRegistry],
    })
);

export const ciCheckDuration = metric(
  'ceviora_ci_check_duration_seconds',
  () =>
    new Histogram({
      name: 'ceviora_ci_check_duration_seconds',
      help: 'Time to answer POST /api/ci/check, by outcome',
      labelNames: ['result'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers: [metricsRegistry],
    })
);

export const ciCheckRejected = metric(
  'ceviora_ci_check_rejected_total',
  () =>
    new Counter({
      name: 'ceviora_ci_check_rejected_total',
      help: 'CI dependency checks refused before they reached the database, by reason',
      labelNames: ['reason'],
      registers: [metricsRegistry],
    })
);

export const osvSyncLastSuccess = metric(
  'ceviora_osv_sync_last_success_timestamp_seconds',
  () =>
    new Gauge({
      name: 'ceviora_osv_sync_last_success_timestamp_seconds',
      help: 'Start time (the data time of a verdict) of the latest OSV sync run that caught up, in Unix seconds',
      labelNames: ['ecosystem'],
      registers: [metricsRegistry],
    })
);

/**
 * A gauge: it is read from `osv_sync_runs` at scrape time, so it can go down when the retention job prunes runs older
 * than 90 days (`ceviora_supply_chain_retention_deleted_total{kind="osv_sync_runs"}`). The latest successful run of
 * each ecosystem is never pruned, so the last-success gauge does not move backwards.
 */
export const osvSyncRuns = metric(
  'ceviora_osv_sync_runs',
  () =>
    new Gauge({
      name: 'ceviora_osv_sync_runs',
      help: 'OSV sync runs kept in osv_sync_runs (the last 90 days), by ecosystem and final status; runs in progress are not counted and the value drops when old runs are pruned',
      labelNames: ['ecosystem', 'status'],
      registers: [metricsRegistry],
    })
);

/** A gauge read from `osv_sync_runs` at scrape time: the job runs in the worker, which is not scraped. */
export const rematchPendingRuns = metric(
  'ceviora_supply_chain_rematch_pending_runs',
  () =>
    new Gauge({
      name: 'ceviora_supply_chain_rematch_pending_runs',
      help: 'Finished OSV sync runs (not skipped) that the re-match job has not processed yet',
      registers: [metricsRegistry],
    })
);

/**
 * GitHub App sync queue (ADR-0026 section 7), read from `github_repositories` at scrape time: the sync runs in the
 * worker, which is not scraped. Both the worker (after each tick) and /api/metrics call `refreshGithubAppSyncMetrics`.
 */
export const githubSyncPending = metric(
  'ceviora_github_app_sync_pending',
  () =>
    new Gauge({
      name: 'ceviora_github_app_sync_pending',
      help: 'Repositories of the GitHub App that are marked for a sync and eligible',
      registers: [metricsRegistry],
    })
);

export const githubSyncOldestMarkAge = metric(
  'ceviora_github_app_sync_oldest_mark_age_seconds',
  () =>
    new Gauge({
      name: 'ceviora_github_app_sync_oldest_mark_age_seconds',
      help: 'Age of the oldest sync mark of an eligible repository whose last sync is not an error (0 when none waits). Errors are counted by ceviora_github_app_repositories{sync_status="error"}: they wait out a pause by design',
      registers: [metricsRegistry],
    })
);

/**
 * The repositories the oldest-mark gauge above leaves out: a workflow check in `error` or `partial` (ADR-0028) waits
 * ERROR_RETRY_AFTER_MS after its last attempt by design, unless a newer push marked it again. Measured from the time
 * such a repository is due again, so the wait itself is not counted (tracked TPA-R3 of stage 2).
 */
export const githubWorkflowWaitOldestDueAge = metric(
  'ceviora_github_app_workflow_wait_oldest_due_age_seconds',
  () =>
    new Gauge({
      name: 'ceviora_github_app_workflow_wait_oldest_due_age_seconds',
      help: 'Seconds since the oldest marked repository whose workflow check is error or partial became due again (its 10-minute wait over, or a newer push); 0 when none is overdue',
      registers: [metricsRegistry],
    })
);

/**
 * The installations waiting for their repository list (a binding, a webhook, the daily mark or a team's request): the
 * age of the oldest mark. The repository gauge above does not see them, so a worker that stopped listing would go
 * unnoticed (TPA-2 of the repository list request, 2026-11-18).
 */
export const githubInstallationListOldestMarkAge = metric(
  'ceviora_github_app_installation_list_oldest_mark_age_seconds',
  () =>
    new Gauge({
      name: 'ceviora_github_app_installation_list_oldest_mark_age_seconds',
      help: 'Age of the oldest repository-list mark of a listable installation (0 when none waits)',
      registers: [metricsRegistry],
    })
);

/**
 * A team's requests for a new repository list (POST /api/github/installations/:id/sync), counted in the web process
 * (scraped): `requested` set the mark, `already` found it set or the request too recent, `stopped` was refused because the sync flag is off. Many requests mean the
 * webhooks are not arriving (check the App's Recent Deliveries). Here, not in app/lib/github-app (the worker side).
 */
export const githubListRequests = metric(
  'ceviora_github_app_list_requests_total',
  () =>
    new Counter({
      name: 'ceviora_github_app_list_requests_total',
      help: 'Requests of a new repository list by a team owner / admin, by outcome (requested, already, stopped)',
      labelNames: ['outcome'],
      registers: [metricsRegistry],
    })
);

export const githubRepositoriesByStatus = metric(
  'ceviora_github_app_repositories',
  () =>
    new Gauge({
      name: 'ceviora_github_app_repositories',
      help: 'Eligible repositories of the GitHub App by the status of their last sync (the closed set of sync-status.ts)',
      labelNames: ['sync_status'],
      registers: [metricsRegistry],
    })
);

export const githubWorkflowScansByStatus = metric(
  'ceviora_github_app_workflow_scans',
  () =>
    new Gauge({
      name: 'ceviora_github_app_workflow_scans',
      help: 'Eligible repositories of installations with the workflow check on, by the status of their last check (the closed set of WORKFLOW_SCAN_STATUS in sync-status.ts; ADR-0028)',
      labelNames: ['workflow_scan_status'],
      registers: [metricsRegistry],
    })
);

export const suspiciousSubmissions = metric(
  'ceviora_supply_chain_suspicious_submissions_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_suspicious_submissions_total',
      help: 'Submissions flagged as suspicious (components dropped, new ref), by kind',
      labelNames: ['kind'],
      registers: [metricsRegistry],
    })
);

/** SEC-1b: submissions whose ref had lost its anchor (the set was deleted) and were compared with the oldest set left. */
export const anchorLost = metric(
  'ceviora_supply_chain_anchor_lost_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_anchor_lost_total',
      help: 'Submissions whose ref had lost its anchor set; compared with the oldest set the ref still has',
      registers: [metricsRegistry],
    })
);

export const retentionDeleted = metric(
  'ceviora_supply_chain_retention_deleted_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_retention_deleted_total',
      help: 'Rows deleted by the supply-chain retention job, by kind (ref_heads, snapshots, component_sets, osv_sync_runs)',
      labelNames: ['kind'],
      registers: [metricsRegistry],
    })
);

export const retentionFailed = metric(
  'ceviora_supply_chain_retention_failed_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_retention_failed_total',
      help: 'Phases of the supply-chain retention job that stopped on an error, by kind',
      labelNames: ['kind'],
      registers: [metricsRegistry],
    })
);

export const notificationFailures = metric(
  'ceviora_supply_chain_notification_failures_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_notification_failures_total',
      help: 'Failed deliveries of suspicious-submission notifications, by channel',
      labelNames: ['channel'],
      registers: [metricsRegistry],
    })
);

export const notificationsDelivered = metric(
  'ceviora_supply_chain_notification_delivered_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_notification_delivered_total',
      help: 'Delivered suspicious-submission notifications (one per recipient and channel), by channel',
      labelNames: ['channel'],
      registers: [metricsRegistry],
    })
);

export const FINDING_NOTIFY_KINDS = ['malicious', 'vulnerable'] as const;
export type FindingNotifyKind = (typeof FINDING_NOTIFY_KINDS)[number];
export const FINDING_NOTIFY_CHANNELS = [
  'email',
  'in_app',
  'queue',
  'internal',
] as const;
export type FindingNotifyChannel = (typeof FINDING_NOTIFY_CHANNELS)[number];

export const findingNotifications = metric(
  'ceviora_supply_chain_finding_notifications_total',
  () =>
    new Counter({
      name: 'ceviora_supply_chain_finding_notifications_total',
      help: 'Finding notifications (one per recipient and channel) by kind, channel and result; queue = the job could not be added',
      labelNames: ['kind', 'channel', 'result'],
      registers: [metricsRegistry],
    })
);

export function recordFindingNotification(
  channel: FindingNotifyChannel,
  result: 'delivered' | 'failed',
  kind: FindingNotifyKind = 'malicious',
  count = 1
): void {
  findingNotifications.inc(
    {
      kind: pick(FINDING_NOTIFY_KINDS, kind, 'malicious'),
      channel: pick(FINDING_NOTIFY_CHANNELS, channel, 'internal'),
      result,
    },
    count
  );
}

/** A gauge read from `audit_logs` at scrape time: the delivery runs in the worker, which is not scraped. */
export const notificationsUndelivered = metric(
  'ceviora_supply_chain_notifications_undelivered',
  () =>
    new Gauge({
      name: 'ceviora_supply_chain_notifications_undelivered',
      help: 'Suspicious-submission notifications of the last 7 days that did not reach the team (pending: not delivered yet; failed: out of attempts; expired: never delivered within 24 hours; finding_email_failed: a malicious finding whose e-mail failed on the last attempt)',
      labelNames: ['state'],
      registers: [metricsRegistry],
    })
);

export function recordCiCheck(
  result: CiCheckResult,
  status: CiCheckStatus,
  seconds: number
): void {
  const r = pick(CI_CHECK_RESULTS, result, 'error');
  ciCheckTotal.inc({
    result: r,
    status: pick(CI_CHECK_STATUSES, status, 'none'),
  });
  ciCheckDuration.observe({ result: r }, seconds);
}

const ECOSYSTEM_KEYS = Object.keys(ECOSYSTEMS) as EcosystemKey[];

export function recordCiCheckEcosystem(
  ecosystem: EcosystemKey,
  result: CiCheckResult,
  status: CiCheckStatus
): void {
  ciCheckByEcosystem.inc({
    ecosystem: pick(ECOSYSTEM_KEYS, ecosystem, 'npm'),
    result: pick(CI_CHECK_RESULTS, result, 'error'),
    status: pick(CI_CHECK_STATUSES, status, 'none'),
  });
}

export function recordMatchLimited(
  ecosystem: string,
  limit: (typeof MATCH_LIMITS_REACHED)[number],
  scope: (typeof MATCH_LIMIT_SCOPES)[number]
): void {
  matchLimited.inc({
    ecosystem: pick(ECOSYSTEM_KEYS, ecosystem.toLowerCase(), 'npm'),
    limit: pick(MATCH_LIMITS_REACHED, limit, 'evaluations'),
    scope: pick(MATCH_LIMIT_SCOPES, scope, 'check'),
  });
}

export function recordPathsDropped(ecosystem: string): void {
  pathsDropped.inc({
    ecosystem: pick(ECOSYSTEM_KEYS, ecosystem.toLowerCase(), 'npm'),
  });
}

export function recordCiCheckRejected(reason: CiCheckRejectReason): void {
  ciCheckRejected.inc({
    reason: pick(CI_CHECK_REJECT_REASONS, reason, 'concurrency'),
  });
}

export function recordSuspicious(kind: SuspiciousKind): void {
  suspiciousSubmissions.inc({ kind: pick(SUSPICIOUS_KINDS, kind, 'new-ref') });
}

export function recordAnchorLost(): void {
  anchorLost.inc();
}

export function recordRetentionDeleted(
  kind: RetentionKind,
  count: number
): void {
  if (count > 0)
    retentionDeleted.inc(
      { kind: pick(RETENTION_KINDS, kind, 'snapshots') },
      count
    );
}

export function recordRetentionFailed(kind: RetentionKind): void {
  retentionFailed.inc({ kind: pick(RETENTION_KINDS, kind, 'snapshots') });
}

export function recordNotificationFailure(channel: NotificationChannel): void {
  notificationFailures.inc({
    channel: pick(NOTIFICATION_CHANNELS, channel, 'internal'),
  });
}

export function recordNotificationDelivered(
  channel: Extract<NotificationChannel, 'email' | 'in_app'>
): void {
  notificationsDelivered.inc({
    channel: pick(NOTIFICATION_CHANNELS, channel, 'internal'),
  });
}

/** A job is `pending` for this long before it counts as late (the queue delivers within seconds). */
export const UNDELIVERED_GRACE_MS = 5 * 60 * 1000;
const UNDELIVERED_LOOKBACK_MS = 7 * 24 * 3600 * 1000;

/**
 * Notifications of the last 7 days that did not reach the team, read from `audit_logs` (the delivery runs in the
 * worker, which is not scraped): `pending` = not delivered yet and older than the grace (queued, retrying, or no
 * worker); `failed` = out of attempts and not made up for by a later delivery (`superseded`); `expired` = closed by the
 * sweep after its horizon, never delivered. Rows without the `delivered` key (written before the queue) are not counted.
 */
export async function refreshNotificationMetrics(
  db: Pick<PrismaClient, '$queryRaw'>,
  now: Date = new Date()
): Promise<void> {
  const since = new Date(now.getTime() - UNDELIVERED_LOOKBACK_MS);
  const late = new Date(now.getTime() - UNDELIVERED_GRACE_MS);
  const [row] = await db.$queryRaw<
    Array<{ pending: number; failed: number; expired: number }>
  >`
    SELECT
      count(*) FILTER (WHERE details->>'delivered' = 'false' AND details->>'deliveryFailed' = 'false'
        AND "createdAt" <= ${late})::int AS pending,
      count(*) FILTER (WHERE details->>'deliveryFailed' = 'true'
        AND COALESCE(details->>'expired', 'false') <> 'true'
        AND COALESCE(details->>'superseded', 'false') <> 'true')::int AS failed,
      count(*) FILTER (WHERE details->>'expired' = 'true'
        AND COALESCE(details->>'superseded', 'false') <> 'true')::int AS expired
    FROM audit_logs
    WHERE action = 'supply_chain.submission.suspicious' AND details->>'notify' = 'true'
      AND "createdAt" >= ${since}`;
  // A malicious finding whose e-mail failed on the last attempt (only the in-app notification reached the team)
  const [mail] = await db.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM audit_logs
    WHERE action = 'supply_chain.finding.email_failed' AND "createdAt" >= ${since}`;
  notificationsUndelivered.set(
    { state: 'finding_email_failed' },
    mail?.count ?? 0
  );
  notificationsUndelivered.set({ state: 'pending' }, row?.pending ?? 0);
  notificationsUndelivered.set({ state: 'failed' }, row?.failed ?? 0);
  notificationsUndelivered.set({ state: 'expired' }, row?.expired ?? 0);
}

// A registry key, or `other`: an unknown ecosystem is never counted as npm (ADR-0032 section 1), and the label set
// stays bounded
const ecosystemLabel = (ecosystem: string) =>
  ecosystemByKey(ecosystem)?.key ?? 'other';

/**
 * The sync runs in the worker, which has no scrape endpoint, so nothing is recorded there: a scrape (in the web
 * process) calls this to take both series from `osv_sync_runs`.
 */
export async function refreshOsvSyncMetrics(
  db: Pick<PrismaClient, 'osvSyncRun'>
): Promise<void> {
  const [counts, latest] = await Promise.all([
    db.osvSyncRun.groupBy({
      by: ['ecosystem', 'status'],
      where: { status: { not: 'running' } },
      _count: { _all: true },
    }),
    latestSuccessByEcosystem(db),
  ]);
  osvSyncRuns.reset();
  for (const row of counts)
    osvSyncRuns.set(
      {
        ecosystem: ecosystemLabel(row.ecosystem),
        status: pick(OSV_SYNC_STATUSES, row.status, 'failed'),
      },
      row._count._all
    );
  for (const [ecosystem, startedAt] of latest)
    osvSyncLastSuccess.set(
      { ecosystem: ecosystemLabel(ecosystem) },
      startedAt.getTime() / 1000
    );
}

/** Runs the re-match job has not processed yet (a growing value means the job is off, stuck or failing). */
export async function refreshRematchMetrics(
  db: Pick<PrismaClient, 'osvSyncRun'>
): Promise<void> {
  const pending = await db.osvSyncRun.count({
    where: { rematchedAt: null, status: { notIn: ['running', 'skipped'] } },
  });
  rematchPendingRuns.set(pending);
}

/**
 * Waiting repositories, the age of the oldest mark (an `error` repository waits out its pause by design and is not
 * counted here), and the repositories by sync status. A query that fails throws before a gauge is set (the caller logs
 * it and the gauges keep their last value). The labels are the closed set of `SyncStatusSchema`: no repository name or
 * id is ever a label.
 */
export async function refreshGithubAppSyncMetrics(
  db: Pick<PrismaClient, '$queryRaw'>,
  now: Date = new Date()
): Promise<void> {
  const [queue, byStatus] = await Promise.all([
    db.$queryRaw<Array<{ n: bigint; oldest: Date | null }>>(
      Prisma.sql`
        SELECT COUNT(*) AS n,
               MIN(r."syncRequestedAt") FILTER (WHERE r."syncStatus" <> 'error'
                 AND r."workflowScanStatus" NOT IN ('error', 'partial')) AS oldest
        FROM ${ELIGIBLE_REPOSITORY_FROM}
        WHERE ${ELIGIBLE_REPOSITORY_WHERE} AND r."syncRequestedAt" IS NOT NULL`
    ),
    db.$queryRaw<Array<{ status: string; n: bigint }>>(
      Prisma.sql`
        SELECT r."syncStatus" AS status, COUNT(*) AS n
        FROM ${ELIGIBLE_REPOSITORY_FROM}
        WHERE ${ELIGIBLE_REPOSITORY_WHERE}
        GROUP BY r."syncStatus"`
    ),
  ]);
  githubSyncPending.set(Number(queue[0]?.n ?? 0));
  const oldest = queue[0]?.oldest;
  githubSyncOldestMarkAge.set(
    oldest ? Math.max(0, (now.getTime() - oldest.getTime()) / 1000) : 0
  );
  const counts = new Map(byStatus.map(row => [row.status, Number(row.n)]));
  for (const status of SyncStatusSchema.options)
    githubRepositoriesByStatus.set(
      { sync_status: status },
      counts.get(status) ?? 0
    );
}

/** Sets `githubInstallationListOldestMarkAge`; a failed query throws before the gauge is set. */
export async function refreshGithubInstallationListMetrics(
  db: Pick<PrismaClient, 'githubInstallation'>,
  now: Date = new Date()
): Promise<void> {
  const { _min } = await db.githubInstallation.aggregate({
    _min: { repositoriesSyncRequestedAt: true },
    where: {
      ...LISTABLE_INSTALLATION,
      repositoriesSyncRequestedAt: { not: null },
    },
  });
  const oldest = _min.repositoriesSyncRequestedAt;
  githubInstallationListOldestMarkAge.set(
    oldest ? Math.max(0, (now.getTime() - oldest.getTime()) / 1000) : 0
  );
}

/**
 * The repositories by the status of their last workflow check (ADR-0028 section 6), for installations that turned the
 * check on. Called next to `refreshGithubAppSyncMetrics`; a failed query throws before the gauge is set.
 */
export async function refreshGithubWorkflowScanMetrics(
  db: Pick<PrismaClient, '$queryRaw'>
): Promise<void> {
  const rows = await db.$queryRaw<Array<{ status: string; n: bigint }>>(
    Prisma.sql`
      SELECT r."workflowScanStatus" AS status, COUNT(*) AS n
      FROM ${ELIGIBLE_REPOSITORY_FROM}
      WHERE ${ELIGIBLE_REPOSITORY_WHERE} AND i."workflowScanEnabledAt" IS NOT NULL
      GROUP BY r."workflowScanStatus"`
  );
  const counts = new Map(rows.map(row => [row.status, Number(row.n)]));
  for (const status of WorkflowScanStatusSchema.options)
    githubWorkflowScansByStatus.set(
      { workflow_scan_status: status },
      counts.get(status) ?? 0
    );
}

/**
 * The age of the oldest overdue repository of `githubWorkflowWaitOldestDueAge`: due at its mark when a push came after
 * the last attempt (or there was none), else at the later of its mark and the last attempt plus the wait. The same
 * conditions as the pickup (sync-runner.ts `pickRepositories`), for installations with the check on. With the flag
 * (`GITHUB_APP_WORKFLOW_SCAN_ENABLED`) off the pickup does not wait, so neither does this: due at the mark. A failed
 * query throws before the gauge is set.
 */
export async function refreshGithubWorkflowWaitMetrics(
  db: Pick<PrismaClient, '$queryRaw'>,
  now: Date = new Date(),
  flagOn: boolean = workflowScanFlagEnabled(),
  waitMs: number = ERROR_RETRY_AFTER_MS
): Promise<void> {
  const rows = await db.$queryRaw<Array<{ due: Date | null }>>(
    Prisma.sql`
      SELECT MIN(CASE
               WHEN NOT ${flagOn} OR r."lastSyncedAt" IS NULL OR r."syncRequestedAt" > r."lastSyncedAt"
                 THEN r."syncRequestedAt"
               ELSE GREATEST(r."syncRequestedAt", r."lastSyncedAt" + make_interval(secs => ${waitMs / 1000}))
             END) AS due
      FROM ${ELIGIBLE_REPOSITORY_FROM}
      WHERE ${ELIGIBLE_REPOSITORY_WHERE}
        AND i."workflowScanEnabledAt" IS NOT NULL
        AND r."syncRequestedAt" IS NOT NULL
        AND r."syncStatus" <> 'error'
        AND r."workflowScanStatus" IN ('error', 'partial')`
  );
  const due = rows[0]?.due;
  githubWorkflowWaitOldestDueAge.set(
    due ? Math.max(0, (now.getTime() - due.getTime()) / 1000) : 0
  );
}

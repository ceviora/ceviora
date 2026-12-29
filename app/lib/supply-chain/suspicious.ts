/**
 * SEC-1 (ADR-0023): submissions that look like a stolen token at work, and how the team is told.
 *
 * Detection compares a submission with a BASELINE, not with the previous head: the largest component set the ref had
 * in the last 7 days. Comparing with the previous head lets a thief shrink a ref step by step (100, 51, 26, 14, 0) or
 * swap every package for a made-up one without ever crossing a threshold. The audit row is written in the transaction
 * of the submission; delivery is a job of the `supply-chain-notify` queue added after the commit
 * (`notify-queue.ts`) and done by the worker (`suspicious-delivery.ts`).
 *
 * Volume: one notification per (project, kind, scope) per hour. A suppressed detection still gets its audit row and is
 * summarised in the next notification. A target that was not reached after the job's own attempts is retried by the next
 * detection (only that one, at most 3 notifications per key and window).
 */
import { withPlannerOff } from './planner';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { Prisma } from '@/lib/generated/prisma/client';
import type { SuspiciousKind } from './metrics';
import { replaceUnsafe } from './text-safety';
import { mailLink, mailLinkBase } from '@/app/lib/notifications/mail-link';

export type { SuspiciousKind };

/**
 * A baseline with fewer components than this is not compared (a tiny project changes by half all the time) ... The
 * ref's anchor uses the same number, counted in package names `(ecosystem, name)`.
 */
export const DROP_MIN_BASELINE_COMPONENTS = 5;
/**
 * ... otherwise, this share of the baseline's (ecosystem, name, version) missing from the submission is a drop. For the
 * anchor, the share of its package names.
 */
export const DROP_MISSING_RATIO = 0.5;

/** The one rule of a drop for a baseline and for the anchor: enough entries, and at least the share of them missing. */
export function isDropShare(count: number, missing: number): boolean {
  return (
    count >= DROP_MIN_BASELINE_COMPONENTS &&
    missing / count >= DROP_MISSING_RATIO
  );
}
/**
 * The baselines of a ref are sets that a submission with its token cannot overwrite: the head from before this window
 * and the distinct sets submitted inside it (the newest BASELINE_NEWEST_SETS and the oldest one). The largest set of
 * the window would not do: a thief could inflate it, and every later submission would be compared with that.
 */
export const BASELINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const BASELINE_NEWEST_SETS = 20;
/** The same project, kind and scope is notified at most once in this window (plus retries, see below). */
export const NOTIFY_SUPPRESS_MS = 60 * 60 * 1000;
/** Notifications (the first one and the retries of failed deliveries) per key and window. */
export const MAX_NOTIFICATIONS_PER_WINDOW = 3;
/** How many of the suppressed refs the next notification lists. */
export const SUPPRESSED_REFS_LISTED = 5;

/** In `failedTargets` when the delivery failed as a whole (no recipients known): the retry goes to everyone. */
export const INTERNAL_FAILURE = '*:internal';

export const SUSPICIOUS_ACTION = 'supply_chain.submission.suspicious';
export const SUSPICIOUS_RESOURCE = 'supply_chain_project';

export type SuspiciousScope = 'default' | 'pull-request';

/**
 * Which comparison made a submission a drop: one of the window's baselines (above), or the ref's ANCHOR, the set the ref
 * had when the team was last told about it (SEC-1b). The window alone misses a thief who removes 49% every 7 days: each
 * step stays under half of every set the window still holds. The anchor does not move with the window: it is set by the
 * ref's first submission and moved only by a notification that went to everyone (the team has seen that state).
 */
export type SuspiciousBasis = 'window' | 'anchor';

/** The anchor is compared by package name: a version update of every package keeps every name, so it is never a drop. */
export interface AnchorDiff {
  /** False when the anchor set no longer exists (retention, or ON DELETE SET NULL in between): the anchor is lost. */
  present: boolean;
  /** The anchor set's distinct (ecosystem, name). */
  count: number;
  /** How many of them the submission does not have. */
  missing: number;
}

/** The anchor makes a drop with the same thresholds as a baseline, by name (fewer names than the minimum: not compared). */
export function anchorDrop(diff: AnchorDiff | null | undefined): boolean {
  return !!diff && diff.present && isDropShare(diff.count, diff.missing);
}

/** The anchor set's distinct names and how many the current set lacks; `present` is false when the set is gone. */
export function anchorDiffQuery(
  anchorSetId: string,
  currentSetId: string
): Prisma.Sql {
  // A LEFT JOIN, not `NOT EXISTS` inside the aggregate: the planner cannot turn a sub-select in a FILTER into an anti
  // join, and runs it as a correlated sub-plan (one index probe per name). The join is a hash join under withHashJoin
  return Prisma.sql`
    SELECT EXISTS (SELECT 1 FROM component_sets WHERE id = ${anchorSetId}) AS present,
      count(*)::int AS count,
      (count(*) FILTER (WHERE c.name IS NULL))::int AS missing
    FROM (SELECT DISTINCT ecosystem, name FROM set_components WHERE "componentSetId" = ${anchorSetId}) AS a
    LEFT JOIN (SELECT DISTINCT ecosystem, name FROM set_components WHERE "componentSetId" = ${currentSetId}) AS c
      ON c.ecosystem = a.ecosystem AND c.name = a.name`;
}

export async function diffAgainstAnchor(
  tx: Prisma.TransactionClient,
  anchorSetId: string,
  currentSetId: string
): Promise<AnchorDiff> {
  // An aggregate without GROUP BY: always exactly one row
  const [row] = await withHashJoin(tx, () =>
    tx.$queryRaw<AnchorDiff[]>(anchorDiffQuery(anchorSetId, currentSetId))
  );
  return row!;
}

/** The anchor columns of a ref's head as read in the submission's transaction. */
export interface HeadAnchor {
  setId: string | null;
  at: Date | null;
}

/** What the submission compares with, and what the head's anchor becomes unless a notification moves it. */
export interface ResolvedAnchor {
  setId: string;
  at: Date;
  diff: AnchorDiff;
  /** The anchor was lost (its set deleted): counted and logged after the commit. */
  lost: boolean;
  /** The head's columns must be written (a lost anchor, or a head from before J2, was anchored again). */
  changed: boolean;
}

/**
 * The anchor of a known ref, read in the transaction of the submission. A head from before J2 (both columns null) or
 * one whose anchor was lost (`anchorSetId` null with `anchorAt` set, or the set gone by the time it is compared) is not
 * read as "no anchor": it is anchored again to the oldest set the ref still has from before this submission (never to
 * the submission itself), and that set is compared in the same transaction (fail-closed). The head keeps that set as
 * its anchor (when the head moves) unless this submission's notification goes to everyone, which moves it to the
 * submission's set (`nextAnchor`). Null when the ref has no such set at all (nothing to compare).
 */
export async function resolveAnchor(
  tx: Prisma.TransactionClient,
  args: {
    projectId: string;
    ref: string;
    snapshotId: string;
    componentSetId: string;
    head: HeadAnchor;
  }
): Promise<ResolvedAnchor | null> {
  let lost = args.head.setId === null && args.head.at !== null;
  if (args.head.setId !== null && args.head.at !== null) {
    const diff = await diffAgainstAnchor(
      tx,
      args.head.setId,
      args.componentSetId
    );
    if (diff.present)
      return {
        setId: args.head.setId,
        at: args.head.at,
        diff,
        lost: false,
        changed: false,
      };
    lost = true;
  }
  const [oldest] = await tx.$queryRaw<
    Array<{ setId: string; createdAt: Date }>
  >`
    SELECT s."componentSetId" AS "setId", s."createdAt"
    FROM dependency_snapshots s
    JOIN component_sets cs ON cs.id = s."componentSetId"
    WHERE s."projectId" = ${args.projectId} AND s.ref = ${args.ref} AND s.id <> ${args.snapshotId}
    ORDER BY s."createdAt" ASC, s.id ASC
    LIMIT 1
    FOR KEY SHARE OF cs`;
  // FOR KEY SHARE: the retention job deletes sets with SKIP LOCKED, so it passes over this one until the head's anchor
  // (written by this transaction) refers to it; without it the upsert could fail on the anchor's foreign key
  if (!oldest) return null;
  const diff = await diffAgainstAnchor(tx, oldest.setId, args.componentSetId);
  // The anchor's time is the time the ref had that set: what the notice tells the team
  return {
    setId: oldest.setId,
    at: oldest.createdAt,
    diff,
    lost,
    changed: true,
  };
}

/** What the audit row and the notice say about a drop, tied to the comparison that made it. */
export type DropEvidence =
  | { basis: null; previousCount: null; missingCount: null; anchorAt: null }
  | {
      basis: SuspiciousBasis;
      previousCount: number;
      missingCount: number;
      anchorAt: Date | null;
    };

/**
 * The window explains a drop in components; only when no baseline of the window does, the anchor (by name) does. A
 * drop that neither explains (which `detectSuspicious` does not produce) has no evidence.
 */
export function dropEvidence(
  worst: BaselineDiff | null,
  anchor: ResolvedAnchor | null
): DropEvidence {
  if (worst)
    return {
      basis: 'window',
      previousCount: worst.count,
      missingCount: worst.missing,
      anchorAt: null,
    };
  if (anchor && anchorDrop(anchor.diff))
    return {
      basis: 'anchor',
      previousCount: anchor.diff.count,
      missingCount: anchor.diff.missing,
      anchorAt: anchor.at,
    };
  return {
    basis: null,
    previousCount: null,
    missingCount: null,
    anchorAt: null,
  };
}

/**
 * Where the head's anchor goes with this submission (SEC-1b), or null when it stays. The GitHub App never moves it. A
 * token submission moves it to its own set only when the team was told about it: a notification to everyone, not a
 * suppressed detection (`notify` false) and not a retry of failed targets. A lost anchor, or a head from before J2,
 * keeps the set it was anchored to again. The head's upsert writes it only when the head moves (out of order: nothing).
 */
export function nextAnchor(args: {
  app: boolean;
  componentSetId: string;
  now: Date;
  suspicious: Pick<SuspiciousEvent, 'notify' | 'retryTargets'> | null;
  anchor: ResolvedAnchor | null;
}): { setId: string; at: Date } | null {
  if (args.app) return null;
  if (args.suspicious?.notify && args.suspicious.retryTargets === null)
    return { setId: args.componentSetId, at: args.now };
  if (args.anchor?.changed)
    return { setId: args.anchor.setId, at: args.anchor.at };
  return null;
}

/** `123/merge`, `123/head`, `refs/pull/123/merge`: refs a CI creates per pull request, not per branch someone chose. */
export function isPullRequestRef(ref: string): boolean {
  return /^\d+\/(merge|head)$/.test(ref) || ref.startsWith('refs/pull/');
}

/** One baseline set: its size, and how many of its (ecosystem, name, version) the submission does not have. */
export interface BaselineDiff {
  count: number;
  missing: number;
}

/** The baseline the submission lost the largest share of, among those that make it a drop; null when none does. */
export function worstBaseline(
  baselines: readonly BaselineDiff[],
  currentCount: number
): BaselineDiff | null {
  let worst: BaselineDiff | null = null;
  const share = (b: BaselineDiff) => b.missing / b.count;
  for (const b of baselines) {
    if (b.count < 1) continue;
    // An empty submission is never normal for a ref that had components, however small it was
    const drop = currentCount === 0 || isDropShare(b.count, b.missing);
    if (
      drop &&
      (!worst ||
        share(b) > share(worst) ||
        (share(b) === share(worst) && b.count > worst.count))
    )
      worst = b;
  }
  return worst;
}

export interface SuspiciousInput {
  /** The ref already has a head. */
  knownRef: boolean;
  baselines: readonly BaselineDiff[];
  /** The ref's anchor compared by name (SEC-1b); absent for the GitHub App and a new ref. */
  anchor?: AnchorDiff | null;
  /** The number of refs the project had before this submission. */
  projectRefs: number;
  currentCount: number;
}

export function detectSuspicious(
  input: SuspiciousInput
): SuspiciousKind | null {
  const { knownRef, baselines, projectRefs, currentCount } = input;
  if (knownRef)
    return worstBaseline(baselines, currentCount) || anchorDrop(input.anchor)
      ? 'components-dropped'
      : null;
  // The first submission of a project always names a new ref
  return projectRefs > 0 ? 'new-ref' : null;
}

export interface SuspiciousEvent {
  auditId: string;
  projectId: string;
  ref: string;
  kind: SuspiciousKind;
  scope: SuspiciousScope;
  /**
   * components-dropped: the baseline's component count (basis `window`) or the anchor's number of package names (basis
   * `anchor`); new-ref: null.
   */
  previousCount: number | null;
  /** components-dropped: which comparison made it a drop (absent on rows from before SEC-1b: `window`). */
  basis?: SuspiciousBasis | null;
  /** components-dropped: how many components (window) or package names (anchor) are missing. */
  missingCount?: number | null;
  /** Basis `anchor`: when the ref had the anchor set. */
  anchorAt?: Date | null;
  currentCount: number;
  tokenId: string;
  tokenName: string;
  tokenPrefix: string;
  /** False when the same key was already notified within NOTIFY_SUPPRESS_MS. */
  notify: boolean;
  /** Set when this notification retries a failed one: only these `userId:channel` targets are sent; null = everyone. */
  retryTargets: string[] | null;
  /** Detections of the same key suppressed since the last notification that was delivered. */
  suppressedCount: number;
  suppressedRefs: string[];
}

/**
 * For each of `setIds` (a duplicate is one set): the set's component count and how many of its (ecosystem, name,
 * version) the set `currentSetId` does not have. One scan of `set_components` for all of them, not one per set.
 *
 * Relies on set_components' primary key (componentSetId, ecosystem, name, version): rows are unique per set, so the
 * rows of a set that the submission lacks are counted exactly by an anti join on (ecosystem, name, version).
 * The planner must not choose a nested loop for it: with statistics taken while the project's sets were small, a
 * `NOT EXISTS` became a nested loop (200 million comparisons, 18 s per baseline for two 20,000-component sets). The
 * statement runs with `enable_nestloop` and `enable_mergejoin` off (transaction-local, put back right after), so the
 * anti join is a hash join whatever the statistics say (a merge join would sort the ~400,000 rows of 20 baselines:
 * 500 ms against 100 ms), and the survivors of all the sets are counted in one `GROUP BY`.
 */
export async function diffAgainstSets(
  tx: Prisma.TransactionClient,
  setIds: readonly string[],
  currentSetId: string
): Promise<BaselineDiff[]> {
  const ids = [...new Set(setIds)];
  if (ids.length === 0) return [];
  return withHashJoin(tx, () =>
    tx.$queryRaw<BaselineDiff[]>(baselineDiffQuery(ids, currentSetId))
  );
}

/**
 * Runs `fn` with nested loop and merge join off, then puts the settings back (transaction-local).
 *
 * Why: the current set was written by this same transaction, so ANALYZE has never seen it and the planner's row
 * estimate for it is tiny. With that estimate it picks a nested loop over the baselines (measured: about 18 s per
 * baseline at 20,000 components). Forcing a hash join keeps the comparison linear whatever the statistics say.
 */
export const withHashJoin = <T>(
  tx: Prisma.TransactionClient,
  fn: () => Promise<T>
): Promise<T> =>
  withPlannerOff(tx, ['enable_nestloop', 'enable_mergejoin'], fn);

/** Size and loss of each baseline set against the current set, in one scan (exported for the plan test). */
export function baselineDiffQuery(
  ids: readonly string[],
  currentSetId: string
): Prisma.Sql {
  return Prisma.sql`
    SELECT cs."componentCount" AS count, COALESCE(g.missing, 0)::int AS missing
    FROM component_sets cs
    LEFT JOIN (
      SELECT b."componentSetId" AS id, count(*) AS missing
      FROM set_components b
      WHERE b."componentSetId" = ANY(${ids}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM set_components c
          WHERE c."componentSetId" = ${currentSetId}
            AND c.ecosystem = b.ecosystem AND c.name = b.name AND c.version = b.version)
      GROUP BY b."componentSetId"
    ) AS g ON g.id = cs.id
    WHERE cs.id = ANY(${ids}::text[])`;
}

export interface RecordArgs {
  projectId: string;
  ref: string;
  tokenId: string;
  ipAddress?: string | null;
  now: Date;
  /** The snapshot and set just created by this submission. */
  snapshotId: string;
  componentSetId: string;
  currentCount: number;
  /** Null when the ref has no head yet. */
  headSnapshotId: string | null;
  projectRefs: number;
  /** The ref's anchor (`resolveAnchor`); null or absent when there is none to compare. */
  anchor?: ResolvedAnchor | null;
}

/**
 * Inside the transaction of the submission: detects, serializes with other submissions of the same (project, kind),
 * decides whether the team is told, and writes the audit row.
 */
export async function recordSuspiciousSubmission(
  tx: Prisma.TransactionClient,
  args: RecordArgs
): Promise<SuspiciousEvent | null> {
  const knownRef = args.headSnapshotId !== null;
  let baselines: BaselineDiff[] = [];
  if (knownRef) {
    const windowStart = new Date(args.now.getTime() - BASELINE_WINDOW_MS);
    // Which sets are compared (unchanged), then one scan for their sizes and losses (`diffAgainstSets`).
    // Two statements under READ COMMITTED: a set the retention job deletes in between is dropped from the
    // baselines. Accepted: retention keeps snapshots 30 days and sets a further day, so a baseline in use is not
    // deleted in practice, and the window is milliseconds.
    const candidates = await tx.$queryRaw<Array<{ id: string }>>`
      WITH recent AS (
        SELECT s."componentSetId" AS id, max(s."createdAt") AS last_at, min(s."createdAt") AS first_at
        FROM dependency_snapshots s
        WHERE s."projectId" = ${args.projectId} AND s.ref = ${args.ref} AND s.id <> ${args.snapshotId}
          AND s."createdAt" >= ${windowStart}
        GROUP BY s."componentSetId"
      )
      (SELECT id FROM recent ORDER BY last_at DESC LIMIT ${BASELINE_NEWEST_SETS})
      UNION (SELECT id FROM recent ORDER BY first_at ASC LIMIT 1)
      UNION (SELECT s."componentSetId" FROM dependency_snapshots s
             WHERE s."projectId" = ${args.projectId} AND s.ref = ${args.ref} AND s.id <> ${args.snapshotId}
               AND s."createdAt" < ${windowStart}
             ORDER BY s."createdAt" DESC LIMIT 1)
      UNION (SELECT s."componentSetId" FROM dependency_snapshots s WHERE s.id = ${args.headSnapshotId})`;
    baselines = await diffAgainstSets(
      tx,
      candidates.map(c => c.id),
      args.componentSetId
    );
  }
  const anchor = knownRef ? (args.anchor ?? null) : null;
  const kind = detectSuspicious({
    knownRef,
    baselines,
    anchor: anchor?.diff ?? null,
    projectRefs: args.projectRefs,
    currentCount: args.currentCount,
  });
  if (!kind) return null;
  const evidence =
    kind === 'components-dropped'
      ? dropEvidence(worstBaseline(baselines, args.currentCount), anchor)
      : dropEvidence(null, null);
  const { basis, previousCount, missingCount, anchorAt } = evidence;

  // Decoys must not use up the notification of a real branch: pull-request refs are a scope of their own
  const scope: SuspiciousScope = isPullRequestRef(args.ref)
    ? 'pull-request'
    : 'default';
  // One writer at a time per (project, kind): two submissions that arrive together cannot both find "nothing notified"
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${args.projectId}:${kind}`}))`;

  const sameKey: Prisma.AuditLogWhereInput = {
    action: SUSPICIOUS_ACTION,
    resourceId: args.projectId,
    AND: [
      { details: { path: ['kind'], equals: kind } },
      { details: { path: ['scope'], equals: scope } },
    ],
  };
  const sameKeyAnd = sameKey.AND as Prisma.AuditLogWhereInput[];
  const claims = await tx.auditLog.findMany({
    where: {
      ...sameKey,
      createdAt: { gte: new Date(args.now.getTime() - NOTIFY_SUPPRESS_MS) },
      AND: [...sameKeyAnd, { details: { path: ['notify'], equals: true } }],
    },
    orderBy: { createdAt: 'desc' },
    take: MAX_NOTIFICATIONS_PER_WINDOW,
    select: { details: true },
  });
  // The first detection notifies everyone. A later one only retries what the latest notification failed to deliver
  // (`failedTargets`, written after the delivery), and only up to MAX_NOTIFICATIONS_PER_WINDOW in all
  let notify = claims.length === 0;
  let retryTargets: string[] | null = null;
  if (!notify && claims.length < MAX_NOTIFICATIONS_PER_WINDOW) {
    const failed = (claims[0]!.details as { failedTargets?: unknown })
      .failedTargets;
    if (Array.isArray(failed) && failed.length > 0) {
      notify = true;
      retryTargets = failed.includes(INTERNAL_FAILURE)
        ? null
        : failed.map(String);
    }
  }

  let suppressedCount = 0;
  let suppressedRefs: string[] = [];
  if (notify && retryTargets === null) {
    // The latest notification that reached the team. A row written before the queue has no `delivered` key: it
    // counts as delivered unless its delivery was marked failed (a missing key cannot be matched with a JSON filter)
    const [last] = await tx.$queryRaw<Array<{ createdAt: Date }>>`
      SELECT "createdAt" FROM audit_logs
      WHERE action = ${SUSPICIOUS_ACTION} AND "resourceId" = ${args.projectId}
        AND details->>'kind' = ${kind} AND details->>'scope' = ${scope} AND details->>'notify' = 'true'
        AND (details->>'delivered' = 'true'
          OR (details->>'delivered' IS NULL AND COALESCE(details->>'deliveryFailed', 'false') = 'false'))
      ORDER BY "createdAt" DESC LIMIT 1`;
    const since = new Date(
      Math.max(
        last?.createdAt.getTime() ?? 0,
        args.now.getTime() - 24 * NOTIFY_SUPPRESS_MS
      )
    );
    const suppressed = await tx.auditLog.findMany({
      where: {
        ...sameKey,
        createdAt: { gt: since },
        AND: [...sameKeyAnd, { details: { path: ['notify'], equals: false } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { details: true },
    });
    suppressedCount = suppressed.length;
    suppressedRefs = [
      ...new Set(
        suppressed.map(s => String((s.details as { ref?: string }).ref ?? ''))
      ),
    ].slice(0, SUPPRESSED_REFS_LISTED);
  }

  const token = await tx.projectToken.findUnique({
    where: { id: args.tokenId },
    select: { prefix: true, name: true },
  });
  const tokenPrefix = token?.prefix ?? '';
  const tokenName = token?.name ?? '';
  const row = await tx.auditLog.create({
    data: {
      userId: null,
      action: SUSPICIOUS_ACTION,
      resource: SUSPICIOUS_RESOURCE,
      resourceId: args.projectId,
      details: {
        projectId: args.projectId,
        ref: args.ref,
        kind,
        scope,
        previousCount,
        currentCount: args.currentCount,
        missingCount,
        basis,
        anchorAt: anchorAt ? anchorAt.toISOString() : null,
        tokenId: args.tokenId,
        tokenPrefix,
        notify,
        retry: retryTargets !== null,
        // Delivery state, kept up to date by the queue worker (suspicious-delivery.ts): `delivered` turns true when
        // every wanted target was reached; `deliveredTargets` are the `userId:channel` reached so far
        delivered: false,
        deliveredTargets: [],
        deliveryFailed: false,
        suppressedCount,
        suppressedRefs,
        retryTargets,
      },
      ipAddress: args.ipAddress ?? null,
    },
    select: { id: true },
  });
  return {
    auditId: row.id,
    projectId: args.projectId,
    ref: args.ref,
    kind,
    scope,
    previousCount,
    basis,
    missingCount,
    anchorAt,
    currentCount: args.currentCount,
    tokenId: args.tokenId,
    tokenName,
    tokenPrefix,
    notify,
    retryTargets,
    suppressedCount,
    suppressedRefs,
  };
}

/** Unsafe characters (the set of plain(): controls, line separators, bidi, zero-width) become spaces: one line. */
const oneLine = replaceUnsafe;

/** The ref is chosen by whoever holds the token: one line, bounded length, `…` when cut. */
export function displayRef(ref: string): string {
  const chars = Array.from(oneLine(ref));
  return chars.length > 100
    ? `${chars.slice(0, 100).join('')}…`
    : chars.join('');
}

const components = (n: number) =>
  `${n} ${n === 1 ? 'component' : 'components'}`;

/** What the notice says arrived: one wording per kind and basis. */
export function whatArrived(event: SuspiciousEvent): string {
  if (event.kind !== 'components-dropped')
    return `a submission for a ref never seen before (${components(event.currentCount)})`;
  const previous = event.previousCount;
  const missing = event.missingCount;
  if (event.basis === 'anchor') {
    const on = event.anchorAt
      ? event.anchorAt.toISOString().slice(0, 10)
      : 'an earlier date';
    return `a submission missing ${missing ?? 0} of the ${previous} packages the ref had on ${on} (${components(event.currentCount)} now)`;
  }
  // A row from before SEC-1b has no missing count: the count alone, as before
  if (missing == null)
    return `a submission whose component count fell (${previous} → ${event.currentCount})`;
  // Packages removed while others were added: the count did not fall, so the notice must not say it did
  if (previous != null && event.currentCount >= previous)
    return `a submission that lost ${missing} of the ${previous} components the ref had (${previous} → ${event.currentCount}: others were added)`;
  return `a submission whose component count fell (${previous} → ${event.currentCount}): ${missing} of the ${previous} components the ref had are missing`;
}

export function describeSuspicious(
  event: SuspiciousEvent,
  projectName: string
): {
  subject: string;
  text: string;
  /** For the in-app notification: `text` without the revocation steps, which carry the (long) absolute URLs. */
  inAppText: string;
  path: string;
  /** The absolute link, or null when the application origin is not a valid one (the mail then names the place) */
  url: string | null;
} {
  const ref = displayRef(event.ref);
  // the project name is a team ADMIN's free text: one line, so it cannot add lines of its own to the notice. Not cut
  // here: the stored notice is cut to its columns, and the e-mail subject keeps the whole name (at most 255 characters)
  const project = oneLine(projectName);
  const path = `/dashboard/projects/${event.projectId}`;
  const base = mailLinkBase();
  const url = base === null ? null : `${base}${path}`;
  const what = whatArrived(event);
  const lines = [
    `Project ${project} received ${what} on ref ${ref}.`,
    `Token: ${displayRef(event.tokenName)} (cvr_${event.tokenPrefix}_…)`,
    'If you did not expect this, revoke the token.',
  ];
  const steps = [
    `How to revoke: open ${mailLink(path, 'Ceviora')}, then Projects → the project → Tokens, and revoke the token. ` +
      `With the API: DELETE ${base ?? ''}/api/supply-chain/projects/${event.projectId}/tokens/${event.tokenId}` +
      (base === null ? ' (API path)' : ''),
  ];
  const suppressed: string[] = [];
  if (event.suppressedCount > 0) {
    const listed = event.suppressedRefs.map(displayRef).join(', ');
    suppressed.push(
      `Since the last notice, ${event.suppressedCount} more ${event.suppressedCount === 1 ? 'submission' : 'submissions'} of the same kind arrived (refs: ${listed}${event.suppressedCount > event.suppressedRefs.length ? ', and more' : ''}).`
    );
  }
  return {
    subject: `[Ceviora] Suspicious submission to project ${project}`,
    text: [...lines, ...steps, ...suppressed].join('\n'),
    inAppText: [...lines, ...suppressed].join('\n'),
    path,
    url,
  };
}

/** The OWNER / ADMIN still in the team of the project, or null when the project or team is gone. */
export async function recipients(db: PrismaClient, projectId: string) {
  const project = await db.supplyChainProject.findFirst({
    where: {
      id: projectId,
      deletedAt: null,
      team: { isActive: true, deletedAt: null },
    },
    select: {
      name: true,
      team: {
        select: {
          id: true,
          members: {
            where: {
              role: { in: ['OWNER', 'ADMIN'] },
              leftAt: null,
              user: { deletedAt: null },
            },
            select: {
              user: { select: { id: true, email: true, emailVerified: true } },
            },
          },
        },
      },
    },
  });
  return project
    ? {
        name: project.name,
        teamId: project.team.id,
        users: project.team.members.map(m => m.user),
      }
    : null;
}

/**
 * DB-1 (ADR-0023): retention of the CI dependency check data. Runs once a day from the worker.
 *
 * What goes, in this order:
 *   1. ref heads not seen for a long time: pull-request refs after 7 days, other refs after 30 days. A project always
 *      keeps one head: its newest non-PR head, or, when it has none, its newest head.
 *   2. snapshots older than 30 days that no head points to
 *   3. component sets (and, by cascade, their components) that no snapshot uses
 *   4. OSV sync runs older than 90 days (never a running one, the latest successful one of an ecosystem, one that a
 *      remaining snapshot refers to, or one that the re-match job has not processed yet)
 * `project_findings` is not deleted by age: it is the history of what the team was told. (Two things leave it later, outside
 * this file: the link to the person who confirmed a response, `app/lib/audit/acknowledger-retention.ts`, and what a project
 * or team deleted 30 days ago left, `app/lib/supply-chain/deleted-projects.ts`, called after this run by the worker.) After heads were deleted, the open
 * findings of those projects whose version is in no head any more are resolved (R1, findings.ts), in the same batch
 * and under the project locks.
 *
 * Safety rules:
 * - Every DELETE names the rows by id (or by the key of the head) taken from a bounded SELECT, and repeats the
 *   conditions of the SELECT. A mistake in a condition deletes too little, never the table. The SELECT and the DELETE
 *   share one SQL fragment so they cannot drift apart.
 * - `dependency_snapshots -> project_ref_heads` is ON DELETE CASCADE: a snapshot that a head points to must never be
 *   deleted, or the head would silently go with it. Hence the head check inside the DELETE itself.
 * - What suspicious.ts reads is kept (see `snapshotDeletable`). The retention of snapshots is never shorter than the
 *   baseline window of the detection.
 * - One batch is one short transaction (SELECT + DELETE of at most BATCH_SIZE rows), at most MAX_BATCHES per phase, so
 *   a run is bounded, locks are held for one batch only, and a failure keeps what earlier batches committed.
 * - One writer per phase: every batch starts with `pg_try_advisory_xact_lock`; a run that does not get it skips the
 *   rest of the phase.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  recordRetentionDeleted,
  recordRetentionFailed,
  type RetentionKind,
} from './metrics';
import { rematchEnabled } from './rematch';
import {
  lockProjects,
  R1_READ_TIMEOUT_MS,
  RESOLVE_VANISHED_BATCH,
  resolveVanishedFindings,
} from './findings';
import { BASELINE_WINDOW_MS } from './suspicious';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A head not seen (no submission for its ref) for this long is dropped; pull-request refs go sooner. */
export const REF_HEAD_RETENTION_MS = 30 * DAY_MS;
export const PR_REF_HEAD_RETENTION_MS = 7 * DAY_MS;
/** Never below the window the suspicious-submission baseline reads (suspicious.ts BASELINE_WINDOW_MS) plus a day. */
export const SNAPSHOT_RETENTION_MS = Math.max(
  30 * DAY_MS,
  BASELINE_WINDOW_MS + DAY_MS
);
/** A set is only removed once it is this old, on top of having no snapshot. */
export const SET_GRACE_MS = DAY_MS;
export const OSV_SYNC_RUN_RETENTION_MS = 90 * DAY_MS;

export const BATCH_SIZE = 1000;
/** A set cascades to every one of its components (up to 20 000), so its batch is much smaller. */
export const SET_BATCH_SIZE = 50;
/**
 * Runs are checked against `dependency_snapshots."osvSyncId"`, which has no index yet (tracked: R3), so a batch of runs
 * is small.
 */
export const RUN_BATCH_SIZE = 50;
export const MAX_BATCHES = 200;
/** One batch, one transaction: far below this, the limit is only a backstop. */
const BATCH_TIMEOUT_MS = 2 * 60 * 1000;

/** The SQL twin of `isPullRequestRef` (suspicious.ts). A test keeps the two in step. */
export const PR_REF_SQL_PATTERN = '^[0-9]+/(merge|head)$';
export const PR_REF_SQL_PREFIX = 'refs/pull/';

export const LOCK_NAMESPACE = 0x73637274; // 'scrt'

export interface RetentionOptions {
  now?: Date;
  /**
   * Keep runs the re-match job has not processed (default: only while SUPPLY_CHAIN_REMATCH_ENABLED=true). With the
   * re-match off nothing will process them, and `mark-runs` leaves them out of the re-match when it is turned on.
   */
  requireRematched?: boolean;
  batchSize?: number;
  setBatchSize?: number;
  runBatchSize?: number;
  maxBatches?: number;
}

export interface RetentionResult {
  deleted: Record<RetentionKind, number>;
  /** Phases that did not run (or stopped) because another run held the lock. */
  skipped: RetentionKind[];
  /** Phases that stopped at MAX_BATCHES with rows left. */
  truncated: RetentionKind[];
  /** Phases that stopped on an error (what earlier batches deleted stays deleted). */
  failed: RetentionKind[];
}

export function retentionEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['SUPPLY_CHAIN_RETENTION_ENABLED'] === 'true';
}

type Tx = Prisma.TransactionClient;
/** One batch: how many rows its SELECT found (a full batch means there may be more) and how many it deleted. */
type Step = (
  tx: Tx,
  db: PrismaClient
) => Promise<{ selected: number; deleted: number }>;

/**
 * Snapshots that may go: older than `cutoff`, not the current snapshot of a head, and not the one that the detection
 * of suspicious submissions takes as "the head from before the window". That one is the newest snapshot of a ref
 * from before the window start (suspicious.ts, third candidate); any window start of a later submission is after
 * `cutoff - window`, so it is the newest snapshot older than `cutoff` of a ref that still has a head. Everything
 * inside the window is newer than `cutoff` and stays by age.
 */
function snapshotDeletable(cutoff: Date): Prisma.Sql {
  return Prisma.sql`
    s."createdAt" < ${cutoff}
    AND NOT EXISTS (SELECT 1 FROM project_ref_heads h WHERE h."snapshotId" = s.id)
    AND NOT (
      EXISTS (SELECT 1 FROM project_ref_heads r WHERE r."projectId" = s."projectId" AND r.ref = s.ref)
      AND NOT EXISTS (
        SELECT 1 FROM dependency_snapshots n
        WHERE n."projectId" = s."projectId" AND n.ref = s.ref AND n."createdAt" < ${cutoff}
          AND (n."createdAt", n.id) > (s."createdAt", s.id)))`;
}

/**
 * Sets that may go: older than `cutoff`, used by no snapshot, and not the anchor of a head (SEC-1b): the anchor is the
 * set the ref had when the team was last told, kept whatever its age. ON DELETE SET NULL on the anchor is the safety net.
 */
function setDeletable(cutoff: Date): Prisma.Sql {
  return Prisma.sql`
    cs."createdAt" < ${cutoff}
    AND NOT EXISTS (SELECT 1 FROM dependency_snapshots s WHERE s."componentSetId" = cs.id)
    AND NOT EXISTS (SELECT 1 FROM project_ref_heads h WHERE h."anchorSetId" = cs.id)`;
}

/**
 * Runs of a finished kind that are old enough. The newest successful run of each ecosystem always stays (it is the
 * `dataSyncedAt` of a verdict), and so does a run that a remaining snapshot refers to. A run the re-match job has not
 * processed (`rematchedAt IS NULL`) stays too while the re-match is on (`requireRematched`): its advisories would
 * otherwise never be matched against the heads. With the re-match off nothing processes a run, and `mark-runs` excludes
 * the runs of that time from the re-match when it is turned on, so they go by age. A skipped run stored nothing and is
 * never re-matched.
 */
function runDeletable(cutoff: Date, requireRematched: boolean): Prisma.Sql {
  return Prisma.sql`
    r.status IN ('succeeded', 'partial', 'failed', 'skipped')
    AND COALESCE(r."finishedAt", r."startedAt") < ${cutoff}
    AND NOT (r.status = 'succeeded' AND r."finishedAt" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM osv_sync_runs l
      WHERE l.ecosystem = r.ecosystem AND l.status = 'succeeded' AND l."finishedAt" IS NOT NULL
        AND (l."startedAt", l.id) > (r."startedAt", r.id)))
    AND NOT EXISTS (SELECT 1 FROM dependency_snapshots s WHERE s."osvSyncId" = r.id)
    ${
      requireRematched
        ? Prisma.sql`AND (r."rematchedAt" IS NOT NULL OR r.status = 'skipped')`
        : Prisma.empty
    }`;
}

const isPr = (alias: 'h' | 'n') =>
  Prisma.sql`(${Prisma.raw(alias)}.ref ~ ${PR_REF_SQL_PATTERN} OR starts_with(${Prisma.raw(alias)}.ref, ${PR_REF_SQL_PREFIX}))`;

/**
 * Heads that may go: past the retention of their kind, and not the one that the project keeps. The project keeps its
 * newest non-PR head; a project with only PR refs keeps its newest head, so that the next submission is a new ref and
 * not "the first one" (suspicious.ts does not flag the first submission of a project).
 */
function headDeletable(headCutoff: Date, prCutoff: Date): Prisma.Sql {
  return Prisma.sql`
    ((${isPr('h')} AND h."lastSeenAt" < ${prCutoff}) OR (NOT ${isPr('h')} AND h."lastSeenAt" < ${headCutoff}))
    AND CASE
      WHEN NOT ${isPr('h')} THEN EXISTS (
        SELECT 1 FROM project_ref_heads n
        WHERE n."projectId" = h."projectId" AND NOT ${isPr('n')}
          AND (n."lastSeenAt", n.ref) > (h."lastSeenAt", h.ref))
      ELSE EXISTS (
        SELECT 1 FROM project_ref_heads n
        WHERE n."projectId" = h."projectId"
          AND (NOT ${isPr('n')} OR (n."lastSeenAt", n.ref) > (h."lastSeenAt", h.ref)))
    END`;
}

/** Projects whose heads are deleted (and whose findings are closed) per transaction: a CI check never waits long for a lock. */
export const HEAD_PROJECT_CHUNK = 50;
/** A chunk is a handful of statements; the lock waits are the only slow part. */
const HEAD_CHUNK_TIMEOUT_MS = 60_000;

const headsStep =
  (now: Date, batch: number): Step =>
  async (tx, db) => {
    const headCutoff = new Date(now.getTime() - REF_HEAD_RETENTION_MS);
    const prCutoff = new Date(now.getTime() - PR_REF_HEAD_RETENTION_MS);
    const rows = await tx.$queryRaw<Array<{ projectId: string; ref: string }>>`
      SELECT h."projectId", h.ref FROM project_ref_heads h
      WHERE ${headDeletable(headCutoff, prCutoff)}
      ORDER BY h."lastSeenAt", h."projectId", h.ref
      LIMIT ${batch}`;
    if (rows.length === 0) return { selected: 0, deleted: 0 };
    // Per HEAD_PROJECT_CHUNK projects, one transaction of its own: it takes the project locks (findings.ts lock order:
    // locks before rows), deletes those heads and closes what they were the last to hold (R1). A CI check of one of
    // these projects waits for at most one chunk, not for the whole batch (the API client gives up after its
    // lock_timeout). The outer transaction only holds the phase lock and the SELECT.
    const byProject = new Map<string, string[]>();
    for (const r of rows) {
      const list = byProject.get(r.projectId);
      if (list) list.push(r.ref);
      else byProject.set(r.projectId, [r.ref]);
    }
    const projects = [...byProject.keys()].sort();
    let deleted = 0;
    for (let i = 0; i < projects.length; i += HEAD_PROJECT_CHUNK) {
      const chunk = projects.slice(i, i + HEAD_PROJECT_CHUNK);
      const pairs = chunk.flatMap(p => byProject.get(p)!.map(ref => [p, ref]));
      deleted += await db.$transaction(
        async inner => {
          await lockProjects(inner, chunk);
          // The conditions are repeated, so a head that was refreshed since the SELECT is kept
          const gone = await inner.$queryRaw<Array<{ projectId: string }>>`
            DELETE FROM project_ref_heads h
            USING unnest(${pairs.map(x => x[0])}::text[], ${pairs.map(x => x[1])}::text[]) AS t(p, r)
            WHERE h."projectId" = t.p AND h.ref = t.r AND ${headDeletable(headCutoff, prCutoff)}
            RETURNING h."projectId"`;
          await resolveVanishedFindings(
            inner,
            [...new Set(gone.map(g => g.projectId))],
            now,
            RESOLVE_VANISHED_BATCH,
            R1_READ_TIMEOUT_MS
          );
          return gone.length;
        },
        { timeout: HEAD_CHUNK_TIMEOUT_MS }
      );
    }
    return { selected: rows.length, deleted };
  };

const snapshotsStep =
  (now: Date, batch: number): Step =>
  async tx => {
    const cutoff = new Date(now.getTime() - SNAPSHOT_RETENTION_MS);
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT s.id FROM dependency_snapshots s
      WHERE ${snapshotDeletable(cutoff)}
      ORDER BY s."createdAt", s.id
      LIMIT ${batch}`;
    if (rows.length === 0) return { selected: 0, deleted: 0 };
    const deleted = await tx.$executeRaw`
      DELETE FROM dependency_snapshots s
      WHERE s.id = ANY(${rows.map(r => r.id)}::text[]) AND ${snapshotDeletable(cutoff)}`;
    return { selected: rows.length, deleted };
  };

const setsStep =
  (now: Date, batch: number): Step =>
  async tx => {
    const cutoff = new Date(now.getTime() - SET_GRACE_MS);
    // FOR UPDATE SKIP LOCKED: a submission that is inserting a snapshot of the set holds a key-share lock on it, so
    // that set is left for the next run instead of being deleted under the submission
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT cs.id FROM component_sets cs
      WHERE ${setDeletable(cutoff)}
      ORDER BY cs."createdAt", cs.id
      LIMIT ${batch}
      FOR UPDATE OF cs SKIP LOCKED`;
    if (rows.length === 0) return { selected: 0, deleted: 0 };
    const deleted = await tx.$executeRaw`
      DELETE FROM component_sets cs
      WHERE cs.id = ANY(${rows.map(r => r.id)}::text[]) AND ${setDeletable(cutoff)}`;
    return { selected: rows.length, deleted };
  };

const runsStep =
  (now: Date, batch: number, requireRematched: boolean): Step =>
  async tx => {
    const cutoff = new Date(now.getTime() - OSV_SYNC_RUN_RETENTION_MS);
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT r.id FROM osv_sync_runs r
      WHERE ${runDeletable(cutoff, requireRematched)}
      ORDER BY r."startedAt", r.id
      LIMIT ${batch}`;
    if (rows.length === 0) return { selected: 0, deleted: 0 };
    const deleted = await tx.$executeRaw`
      DELETE FROM osv_sync_runs r
      WHERE r.id = ANY(${rows.map(r => r.id)}::text[]) AND ${runDeletable(cutoff, requireRematched)}`;
    return { selected: rows.length, deleted };
  };

export async function runRetention(
  db: PrismaClient,
  options: RetentionOptions = {}
): Promise<RetentionResult> {
  const now = options.now ?? new Date();
  const batch = Math.max(1, options.batchSize ?? BATCH_SIZE);
  const setBatch = Math.max(1, options.setBatchSize ?? SET_BATCH_SIZE);
  const runBatch = Math.max(1, options.runBatchSize ?? RUN_BATCH_SIZE);
  const max = Math.max(1, options.maxBatches ?? MAX_BATCHES);
  const requireRematched = options.requireRematched ?? rematchEnabled();
  const result: RetentionResult = {
    deleted: {
      ref_heads: 0,
      snapshots: 0,
      component_sets: 0,
      osv_sync_runs: 0,
    },
    skipped: [],
    truncated: [],
    failed: [],
  };

  const phases: Array<[RetentionKind, number, Step]> = [
    ['ref_heads', batch, headsStep(now, batch)],
    ['snapshots', batch, snapshotsStep(now, batch)],
    ['component_sets', setBatch, setsStep(now, setBatch)],
    ['osv_sync_runs', runBatch, runsStep(now, runBatch, requireRematched)],
  ];

  for (const [kind, size, step] of phases) {
    try {
      let finished = false;
      for (let i = 0; i < max && !finished; i++) {
        const outcome = await db.$transaction(
          async tx => {
            const [{ locked }] = await tx.$queryRaw<Array<{ locked: boolean }>>`
              SELECT pg_try_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${kind})) AS locked`;
            return locked ? step(tx, db) : null;
          },
          { timeout: BATCH_TIMEOUT_MS }
        );
        if (!outcome) {
          result.skipped.push(kind);
          finished = true;
          break;
        }
        result.deleted[kind] += outcome.deleted;
        recordRetentionDeleted(kind, outcome.deleted);
        // A short batch means the SELECT found everything; a batch that deleted nothing would only repeat itself
        finished = outcome.selected < size || outcome.deleted === 0;
      }
      if (!finished) result.truncated.push(kind);
    } catch (error) {
      // Earlier batches are committed; the next phases still run and the next day tries again
      result.failed.push(kind);
      recordRetentionFailed(kind);
      logger.error('Supply-chain retention phase failed', {
        metadata: { kind, error: (error as Error).message },
      });
    }
  }
  logger.info('Supply-chain retention finished', {
    metadata: {
      deleted: result.deleted,
      skipped: result.skipped,
      truncated: result.truncated,
      failed: result.failed,
    },
  });
  // Nothing worked (the database is down, a permission is missing): fail the job so that BullMQ and its alerts see it
  if (result.failed.length === phases.length)
    throw new Error('supply-chain retention: every phase failed');
  return result;
}

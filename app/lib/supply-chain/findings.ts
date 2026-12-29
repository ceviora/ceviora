/**
 * The rules that open and close `project_findings` (ADR-0023 section 5, "再照合と resolve の規則").
 *
 * - Reopen: a resolved finding that matches again gets `resolvedAt = NULL` and `openedAt = now`; `notifiedAt` stays (the
 *   time of the last notification). The notification predicate in the ADR reads `notifiedAt < openedAt`.
 * - R1 (`resolveVanishedFindings`): an open finding whose (ecosystem, name, version) is in no existing head of its
 *   project is resolved.
 * - Three places evaluate: the CI check after it switched a head (check-service.ts), the re-match job (rematch.ts, which
 *   also applies R2: the advisory was withdrawn or no longer matches) and the retention job after it deleted heads
 *   (retention.ts). Every write goes through `withProjectLock`, so two of them on the same project never interleave: the
 *   final state does not depend on which one ran first.
 *
 * One exception: the severity backfill (`supply-chain:rollout severity`, rollout.ts) writes only the `severity` column
 * of findings without a project lock, skipping rows another writer has locked (`FOR UPDATE SKIP LOCKED`).
 *
 * Lock order (keeps the three from deadlocking): a project advisory lock is taken before any row it protects is
 * written, and nothing that holds one waits for another kind of lock held by a holder of a project lock.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { isStatementTimeoutError } from '@/lib/db-errors';
import { withHashJoin } from './suspicious';
import { logger } from '@/app/lib/monitoring/logger';

/** First key of `pg_advisory_xact_lock(int, int)` for the project locks ('scfp'); retention.ts uses 'scrt'. */
export const PROJECT_LOCK_NAMESPACE = 0x73636670;

type Tx = Prisma.TransactionClient;

/** Statements here are short; a project lock is only ever held for one project's findings. */
export const PROJECT_TX_TIMEOUT_MS = 60_000;

/**
 * The rank a finding copies from its advisory `a` (ADR-0023 section 5): never one for a malicious advisory. For the
 * inbox order only. Every SQL writer of `project_findings.severity` uses this; `newFindingRows` (check-service.ts) is
 * the same rule in TypeScript.
 */
export const FINDING_SEVERITY = Prisma.sql`(CASE WHEN a."isMalicious" THEN NULL ELSE a.severity END)`;

/** Serializes the finding writes of one project. Released at the end of the transaction. */
export async function lockProject(tx: Tx, projectId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_LOCK_NAMESPACE}::int, hashtext(${projectId}))`;
}

/** Takes the locks of several projects in a fixed order (sorted ids), so two callers cannot wait on each other. */
export async function lockProjects(
  tx: Tx,
  projectIds: readonly string[]
): Promise<void> {
  for (const id of [...new Set(projectIds)].sort()) await lockProject(tx, id);
}

/** Runs `fn` in a transaction that holds the finding lock of `projectId`. */
export function withProjectLock<T>(
  db: PrismaClient,
  projectId: string,
  fn: (tx: Tx) => Promise<T>,
  /** Runs first in the transaction, before the lock is taken (e.g. to set statement_timeout / lock_timeout). */
  options: { before?: (tx: Tx) => Promise<void> } = {}
): Promise<T> {
  return db.$transaction(
    async tx => {
      await options.before?.(tx);
      await lockProject(tx, projectId);
      return fn(tx);
    },
    { timeout: PROJECT_TX_TIMEOUT_MS }
  );
}

export interface FindingKey {
  advisoryId: string;
  ecosystem: string;
  name: string;
  version: string;
}

/**
 * A resolved finding that nobody confirmed is copied to `project_finding_periods` when it reopens only if it had been
 * resolved for at least this long. It only slows how fast the table grows (a flapping dependency would add a row per
 * check); it says nothing about which periods matter. A confirmed one is always copied (ADR-0023 section 5).
 */
export const PERIOD_MIN_RESOLVED_MS = 24 * 60 * 60 * 1000;

/** Most closed periods kept per finding; the confirmed ones are kept first, then the newest `openedAt`. */
export const PERIODS_PER_FINDING = 10;

/**
 * The ids of the resolved findings among `keys`. `osv_advisories` must stay out of this join: with it, and with
 * `project_findings` counted as empty just after a large delete, the planner paired every key with every finding (10 to
 * 20 s for 5,000 keys). As a safeguard against another such plan the read is given `readTimeoutMs` and, when it runs out
 * of it, read again with a hash join. What is written goes by these ids.
 */
async function resolvedIdsAmong(
  tx: Tx,
  projectId: string,
  keys: readonly FindingKey[],
  readTimeoutMs: number
): Promise<string[]> {
  const read = () =>
    tx.$queryRaw<Array<{ id: string }>>`
      SELECT p.id
      FROM unnest(${keys.map(k => k.advisoryId)}::text[], ${keys.map(k => k.ecosystem)}::text[],
                  ${keys.map(k => k.name)}::text[], ${keys.map(k => k.version)}::text[])
        AS f("advisoryId", ecosystem, name, version)
      JOIN project_findings p
        ON p."advisoryId" = f."advisoryId" AND p.ecosystem = f.ecosystem
          AND p.name = f.name AND p.version = f.version
      WHERE p."projectId" = ${projectId} AND p."resolvedAt" IS NOT NULL`;
  const guarded = await timeoutIsLongerThan(tx, readTimeoutMs);
  let rows = guarded ? await readWithin(tx, readTimeoutMs, read) : await read();
  if (rows === null) {
    logger.warn('A reopen ran out of time and reads with a hash join', {
      metadata: { kind: 'reopen-fallback', projectId },
    });
    rows = await withHashJoin(tx, read);
  }
  return [...new Set(rows.map(r => r.id))];
}

/**
 * Reopens the resolved findings among `keys`: `resolvedAt` back to NULL, `openedAt = now`, `notifiedAt` untouched, and
 * the acknowledgement cleared (the version is installed again, so the secrets of the new installs have not been revoked;
 * ADR-0023 section 5). Returns how many were reopened. Findings that are open (or do not exist) are not touched. The
 * caller holds the project lock.
 *
 * Before a row is overwritten, the period that ends here is copied to `project_finding_periods` (confirmed, or resolved
 * for at least `PERIOD_MIN_RESOLVED_MS`), from the row as it was: one statement locks it, copies it and updates it. When
 * something was copied, only `PERIODS_PER_FINDING` periods of those findings are kept. The rows to write and to delete
 * are named by their primary key, which is the right plan whatever the statistics say.
 */
export async function reopenFindings(
  tx: Tx,
  projectId: string,
  keys: readonly FindingKey[],
  now: Date,
  readTimeoutMs: number = R1_READ_TIMEOUT_MS
): Promise<number> {
  if (keys.length === 0) return 0;
  const ids = await resolvedIdsAmong(tx, projectId, keys, readTimeoutMs);
  if (ids.length === 0) return 0;
  const copyBefore = new Date(now.getTime() - PERIOD_MIN_RESOLVED_MS);
  const [row] = await tx.$queryRaw<
    Array<{ reopened: number; copied: string[] | null }>
  >`
    WITH target AS (
      SELECT p.id, p."projectId", p."isMalicious", p."openedAt", p."resolvedAt", p."acknowledgedAt", p."acknowledgedById"
      FROM project_findings p
      WHERE p.id = ANY(${ids}::text[]) AND p."projectId" = ${projectId} AND p."resolvedAt" IS NOT NULL
      FOR UPDATE OF p
    ), copied AS (
      INSERT INTO project_finding_periods (id, "findingId", "projectId", "isMalicious", "openedAt", "resolvedAt",
                                           "acknowledgedAt", "acknowledgedById")
      SELECT gen_random_uuid()::text, t.id, t."projectId", t."isMalicious", t."openedAt", t."resolvedAt",
             t."acknowledgedAt", t."acknowledgedById"
      FROM target t
      WHERE t."acknowledgedAt" IS NOT NULL OR t."resolvedAt" <= ${copyBefore}::timestamp
      ON CONFLICT ("findingId", "openedAt") DO NOTHING
      RETURNING "findingId"
    ), reopened AS (
      UPDATE project_findings p
      SET "resolvedAt" = NULL, "openedAt" = ${now}, "acknowledgedAt" = NULL, "acknowledgedById" = NULL,
          -- the advisory's rank at the reopen, for the inbox order only (ADR-0023 section 5)
          severity = (SELECT ${FINDING_SEVERITY} FROM osv_advisories a WHERE a.id = p."advisoryId")
      -- the ids come from the target rows so that it is read first: a row that this statement has updated already is left out
      -- of its FOR UPDATE without a word, and its period would not be copied
      WHERE p.id = ANY(ARRAY(SELECT t.id FROM target t))
      RETURNING p.id
    )
    SELECT (SELECT count(*) FROM reopened)::int AS reopened,
           (SELECT array_agg(DISTINCT "findingId") FROM copied) AS copied`;
  await keepNewestPeriods(tx, row?.copied ?? []);
  return row?.reopened ?? 0;
}

/** Deletes the periods of `findingIds` beyond `PERIODS_PER_FINDING` (confirmed ones are kept first, then the newest). */
async function keepNewestPeriods(
  tx: Tx,
  findingIds: readonly string[]
): Promise<void> {
  if (findingIds.length === 0) return;
  const extra = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM (
      SELECT id, row_number() OVER (
               PARTITION BY "findingId"
               ORDER BY ("acknowledgedAt" IS NOT NULL) DESC, "openedAt" DESC, id) AS rank
      FROM project_finding_periods
      WHERE "findingId" = ANY(${[...findingIds]}::text[])
    ) ranked
    WHERE rank > ${PERIODS_PER_FINDING}::int`;
  if (extra.length === 0) return;
  await tx.$executeRaw`
    DELETE FROM project_finding_periods WHERE id = ANY(${extra.map(e => e.id)}::text[])`;
}

/**
 * Most findings one R1 statement closes. Closing a row costs about 30 microseconds (the row and its 8 indexes: 150,000
 * rows took 4.3 s and 300,000 took 9.8 s in one statement, against a 10 s statement_timeout of a CI check), so a
 * statement of this size takes 0.2 to 0.6 s (measured, with 300,000 rows closed in rounds) and stays far under every limit; the work is split into rounds instead.
 */
export const RESOLVE_VANISHED_BATCH = 10_000;

/**
 * How long the read of a round of R1 may run before it is read the other way (`vanishedByFullJoin`). With usable
 * statistics the read takes well under 100 ms for a project of up to some 40,000 open findings, and passes this limit
 * only where some 300,000 are open, or 200 heads are new to the statistics. With `set_components` counted as (almost) empty, which an ANALYZE after a large
 * delete can leave for a minute or so, the planner pairs every finding with every component and it takes minutes. Each
 * time the limit is reached the database client also logs `db.statement_timeout` as an error and counts it in
 * `ceviora_db_timeouts_total`; the `r1-fallback` warning after it says that the call went on.
 */
export const R1_READ_TIMEOUT_MS = 1_500;

type VanishedFinding = FindingKey & { id: string };

/** The transaction's statement_timeout is off or longer than `ms`: only then is a shorter one set for the read. */
async function timeoutIsLongerThan(tx: Tx, ms: number): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ ms: number }>>`
    SELECT (extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::float8 AS ms`;
  return row!.ms === 0 || row!.ms > ms;
}

/**
 * Runs one read under a statement_timeout of `ms`; null when it ran out of time. The savepoint keeps what the
 * transaction has written before a timeout, and going back to it, after a success too, puts the caller's
 * statement_timeout back (RELEASE alone would keep the short one). The read writes nothing, so nothing is lost.
 */
async function readWithin<T>(
  tx: Tx,
  ms: number,
  read: () => Promise<T>
): Promise<T | null> {
  await tx.$executeRaw`SAVEPOINT r1_read`;
  await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
  let result: T | null = null;
  try {
    result = await read();
  } catch (error) {
    if (!isStatementTimeoutError(error)) throw error;
  }
  await tx.$executeRaw`ROLLBACK TO SAVEPOINT r1_read`;
  await tx.$executeRaw`RELEASE SAVEPOINT r1_read`;
  return result;
}

/**
 * All the vanished findings of the project after the key, read in a way that no statistics can turn into findings x
 * components: the distinct components of the project's heads once, and a FULL JOIN with its open findings. A full join is
 * a hash or a merge join, never a nested loop. It cannot stop early, so it is read once for all the rounds that are left
 * and not once a round. The inner OFFSET 0 keeps the DISTINCT apart from the read of `set_components`: together, the
 * planner took the index on (ecosystem, name, version), whose order suits the DISTINCT, and read the components of every
 * other project too.
 */
function vanishedByFullJoin(
  tx: Tx,
  projectId: string,
  after: FindingKey | null
): Promise<Array<{ id: string }>> {
  return tx.$queryRaw`
    WITH sets AS MATERIALIZED (
      SELECT DISTINCT (SELECT s."componentSetId" FROM dependency_snapshots s WHERE s.id = h."snapshotId") AS id
      FROM project_ref_heads h WHERE h."projectId" = ${projectId}),
    present AS MATERIALIZED (
      SELECT DISTINCT r.ecosystem, r.name, r.version FROM (
        SELECT c.ecosystem, c.name, c.version FROM set_components c
        WHERE c."componentSetId" = ANY(ARRAY(SELECT id FROM sets)) OFFSET 0) r)
    SELECT f.id
    FROM (
      SELECT o.id, o."advisoryId", o.ecosystem, o.name, o.version FROM project_findings o
      WHERE o."projectId" = ${projectId} AND o."resolvedAt" IS NULL
        AND (o."advisoryId", o.ecosystem, o.name, o.version)
          > (${after?.advisoryId ?? ''}, ${after?.ecosystem ?? ''}, ${after?.name ?? ''}, ${after?.version ?? ''})
      OFFSET 0) f
    FULL JOIN present p ON p.ecosystem = f.ecosystem AND p.name = f.name AND p.version = f.version
    WHERE p.name IS NULL
    ORDER BY f."advisoryId", f.ecosystem, f.name, f.version`;
}

/** Closes the given findings of the project (one statement, by primary key). Returns how many were open. */
const closeFindings = (
  tx: Tx,
  projectId: string,
  findings: ReadonlyArray<{ id: string }>,
  now: Date
): Promise<number> =>
  tx.$executeRaw`
        UPDATE project_findings
        SET "resolvedAt" = ${now}
        WHERE "projectId" = ${projectId} AND id = ANY(${findings.map(v => v.id)}::text[])
          AND "resolvedAt" IS NULL`;

/**
 * R1: resolves the open findings of `projectIds` whose version is in no existing head of the project (`NOT EXISTS` on
 * the primary key of `set_components`). Returns how many were resolved. The caller holds the project locks.
 *
 * One project at a time, in rounds of at most `batch` rows: a read of the next vanished findings of the project in unique
 * key order (a keyset: after the last one of the previous round; the project is an equality, so the unique index gives
 * the order and no round starts again from the first row), then one update of exactly those ids by primary key. One
 * statement is therefore bounded by `batch`, not by how many findings have vanished (a transaction timer of the caller
 * does not stop a running statement, it only rolls back after it: the lock stays held until then). Without the keyset
 * the planner read the project's rows from the start of the table on every round (SEC-20). The rounds in the one
 * transaction are not committed apart: the caller's transaction still commits or rolls back as a whole.
 *
 * Every caller of the application passes `R1_READ_TIMEOUT_MS` as `readTimeoutMs` (r1-callers-bounded.test.ts); without
 * it the read has no limit of its own. When a read runs out of it, the rest of the project, and the projects after it in
 * the call, are read once each with `vanishedByFullJoin` and closed in the same rounds. A caller whose own
 * statement_timeout is not longer keeps it, and its timeout is thrown. 0 reads that way from the start (tests).
 */
export async function resolveVanishedFindings(
  tx: Tx,
  projectIds: readonly string[],
  now: Date,
  batch: number = RESOLVE_VANISHED_BATCH,
  readTimeoutMs?: number
): Promise<number> {
  let resolved = 0;
  let fullJoin = readTimeoutMs === 0;
  let guarded: boolean | undefined;
  for (const projectId of [...new Set(projectIds)].sort()) {
    let after: FindingKey | null = null;
    for (;;) {
      const read = (): Promise<VanishedFinding[]> =>
        tx.$queryRaw`
        SELECT f.id, f."advisoryId", f.ecosystem, f.name, f.version FROM project_findings f
        WHERE f."projectId" = ${projectId} AND f."resolvedAt" IS NULL
          AND (f."advisoryId", f.ecosystem, f.name, f.version)
            > (${after?.advisoryId ?? ''}, ${after?.ecosystem ?? ''}, ${after?.name ?? ''}, ${after?.version ?? ''})
          AND NOT EXISTS (
            SELECT 1
            FROM project_ref_heads h
            JOIN dependency_snapshots s ON s.id = h."snapshotId"
            JOIN set_components c ON c."componentSetId" = s."componentSetId"
            WHERE h."projectId" = f."projectId"
              AND c.ecosystem = f.ecosystem AND c.name = f.name AND c.version = f.version)
        ORDER BY f."advisoryId", f.ecosystem, f.name, f.version
        LIMIT ${batch}`;
      let vanished: VanishedFinding[] | null = null;
      if (!fullJoin) {
        guarded ??=
          readTimeoutMs !== undefined &&
          (await timeoutIsLongerThan(tx, readTimeoutMs));
        vanished =
          guarded && readTimeoutMs !== undefined
            ? await readWithin(tx, readTimeoutMs, read)
            : await read();
        if (vanished === null) {
          fullJoin = true;
          logger.warn('R1 ran out of time and reads with a full join', {
            metadata: { kind: 'r1-fallback', projectId },
          });
        }
      }
      if (vanished === null) {
        const rest = await vanishedByFullJoin(tx, projectId, after);
        for (let i = 0; i < rest.length; i += batch)
          resolved += await closeFindings(
            tx,
            projectId,
            rest.slice(i, i + batch),
            now
          );
        break;
      }
      if (vanished.length === 0) break;
      resolved += await closeFindings(tx, projectId, vanished, now);
      // A round that was not full found them all
      if (vanished.length < batch) break;
      after = vanished[vanished.length - 1]!;
    }
  }
  return resolved;
}

/** R2: resolves the given open findings (the caller decided that they no longer match). Returns how many. */
export async function resolveFindingsById(
  tx: Tx,
  projectId: string,
  findingIds: readonly string[],
  now: Date
): Promise<number> {
  if (findingIds.length === 0) return 0;
  return tx.$executeRaw`
    UPDATE project_findings
    SET "resolvedAt" = ${now}
    WHERE "projectId" = ${projectId} AND id = ANY(${[...findingIds]}::text[]) AND "resolvedAt" IS NULL`;
}

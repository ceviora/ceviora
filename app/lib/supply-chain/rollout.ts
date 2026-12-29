/**
 * One-off rollout steps (ADR-0023 §5「反映の手順」, ADR-0032 section 5): the `openedAt` / `rematchedAt` backfills, the
 * re-sync of one ecosystem, and the severity backfill. Each is safe to run more than once.
 */
import { isDeepStrictEqual } from 'node:util';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { DEFAULT_STALE_AFTER_MS } from './check-service';
import { OSV_SYNC_MAX_RECORDS } from './osv-sync';
import { advisorySeverity, type AdvisorySeverity } from './cvss';
import { FINDING_SEVERITY } from './findings';

type Db = Pick<PrismaClient, '$executeRaw' | '$queryRaw'>;

/**
 * `prisma db push` fills every existing row with the same push time T. Put `firstSeenAt` back only on the rows that
 * still hold exactly T, so a second run (or a run after the app has started writing `openedAt` on reopen) changes
 * nothing it should not. Dry-run counts the rows.
 */
export async function backfillOpenedAt(
  db: Db,
  pushedAt: Date,
  apply: boolean
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM project_findings WHERE "openedAt" = ${pushedAt}`;
    return Number(rows[0]?.n ?? 0);
  }
  return db.$executeRaw`
    UPDATE project_findings SET "openedAt" = "firstSeenAt" WHERE "openedAt" = ${pushedAt}`;
}

/** Rows that would be notified again because `openedAt` was not backfilled. 0 means the backfill is complete. */
export async function countOpenedAtGaps(db: Db): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*)::bigint AS n FROM project_findings
    WHERE "resolvedAt" IS NULL AND "notifiedAt" IS NOT NULL AND "notifiedAt" < "openedAt"`;
  return Number(rows[0]?.n ?? 0);
}

/** Mark the runs that existed before re-matching shipped, so the re-match job does not replay all of them. */
export async function markExistingRunsRematched(
  db: Db,
  apply: boolean
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM osv_sync_runs WHERE "rematchedAt" IS NULL`;
    return Number(rows[0]?.n ?? 0);
  }
  return db.$executeRaw`
    UPDATE osv_sync_runs SET "rematchedAt" = COALESCE("finishedAt", "startedAt") WHERE "rematchedAt" IS NULL`;
}

/**
 * `resync --ecosystem <key>` (ADR-0032 section 5): makes every advisory of one ecosystem pending again, so the next
 * runs fetch and store them anew (for example after a change of how that ecosystem's names or versions are stored).
 * The mapping rows are kept and their `modified` is moved to the epoch: deleting them could empty the table, and an
 * empty table is backfilled as npm by the next run. Only that ecosystem's rows change. Dry-run counts the rows.
 */
export async function resyncEcosystem(
  db: Db,
  ecosystem: string,
  apply: boolean
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM osv_advisory_ecosystems WHERE ecosystem = ${ecosystem}`;
    return Number(rows[0]?.n ?? 0);
  }
  return db.$executeRaw`
    UPDATE osv_advisory_ecosystems SET modified = to_timestamp(0) WHERE ecosystem = ${ecosystem}`;
}

/**
 * What a resync of `pending` advisories costs: the runs it takes (a run stores at most 25,000 records, or less when it
 * reaches its 20-minute budget), during which no run of that ecosystem succeeds, so its CI checks answer `stale` once
 * SUPPLY_CHAIN_STALE_AFTER_MS has passed (ADR-0032 section 5).
 */
export function resyncCatchUpNote(pending: number): string {
  const runs = Math.max(1, Math.ceil(pending / OSV_SYNC_MAX_RECORDS));
  const hours = DEFAULT_STALE_AFTER_MS / 3_600_000;
  return `about ${runs} run(s) of 15 minutes or more to catch up: until then no run of this ecosystem succeeds, and its CI checks answer stale after SUPPLY_CHAIN_STALE_AFTER_MS (default ${hours} hours)`;
}

/** Rows one round of the severity backfill reads or writes. */
export const SEVERITY_BACKFILL_BATCH = 1_000;

/**
 * The parts of a stored record that `advisorySeverity` reads, so that a round does not load whole records (a record may
 * be up to 2 MiB). tests/integration/supply-chain/severity-write.db.test.ts checks that it gives the same result as `raw`.
 */
export const SEVERITY_INPUT_SQL = Prisma.sql`jsonb_build_object(
  'id', raw->'id',
  'severity', raw->'severity',
  'database_specific', jsonb_build_object('severity', raw#>'{database_specific,severity}'))`;

/** The stored columns differ from the computed ones; a value outside the schema always differs (CRO-2). */
function storedDiffers(
  stored: {
    severity: number | null;
    severitySource: string | null;
    cvss: unknown;
  },
  computed: AdvisorySeverity
): boolean {
  return (
    stored.cvss === null ||
    !isDeepStrictEqual(
      {
        severity: stored.severity,
        severitySource: stored.severitySource,
        cvss: stored.cvss,
      },
      computed
    )
  );
}

/**
 * The advisories pass of `severity`: computes every advisory's severity again from its stored record and writes the rows
 * whose columns differ, including a row not computed yet (SQL NULL) and a value outside the schema. In rounds of `batch`
 * rows in primary key order. A row is written only if the sync has not stored it again since it was read (same
 * `modified` and `syncedAt`); a row skipped that way is the sync's to write, and the next run checks it again.
 * `syncedAt` does not move. Returns the rows written (dry-run: the rows that differ).
 */
export async function backfillAdvisorySeverity(
  db: Db,
  apply: boolean,
  batch = SEVERITY_BACKFILL_BATCH
): Promise<number> {
  let count = 0;
  let after = '';
  for (;;) {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        modified: Date;
        syncedAt: Date;
        input: unknown;
        severity: number | null;
        severitySource: string | null;
        cvss: unknown;
      }>
    >`
      SELECT id, modified, "syncedAt", ${SEVERITY_INPUT_SQL} AS input, severity, "severitySource", cvss
      FROM osv_advisories WHERE id > ${after} ORDER BY id LIMIT ${batch}`;
    if (rows.length === 0) break;
    after = rows[rows.length - 1].id;
    const changed = rows.flatMap(r => {
      const computed = advisorySeverity(r.input);
      return storedDiffers(r, computed) ? [{ ...r, computed }] : [];
    });
    if (!apply) count += changed.length;
    else if (changed.length > 0)
      count += await db.$executeRaw`
        UPDATE osv_advisories o
        SET severity = u.severity, "severitySource" = u.source, cvss = u.cvss
        FROM unnest(${changed.map(c => c.id)}::text[],
                    ${changed.map(c => c.modified.toISOString())}::timestamptz[],
                    ${changed.map(c => c.syncedAt.toISOString())}::timestamptz[],
                    ${changed.map(c => c.computed.severity)}::smallint[],
                    ${changed.map(c => c.computed.severitySource)}::text[],
                    ${changed.map(c => JSON.stringify(c.computed.cvss))}::text[]::jsonb[])
          AS u(id, modified, "syncedAt", severity, source, cvss)
        WHERE o.id = u.id
          AND o.modified = (u.modified AT TIME ZONE 'UTC') AND o."syncedAt" = (u."syncedAt" AT TIME ZONE 'UTC')`;
    if (rows.length < batch) break;
  }
  return count;
}

/**
 * The findings pass of `severity`: copies the advisory's rank (FINDING_SEVERITY) to the findings whose copy differs. In
 * windows of `batch` findings in primary key order, so that one statement reads a bounded number of rows however few
 * differ. It takes no project lock (findings.ts): rows another writer has locked are skipped, and the next run takes
 * them. Returns the rows written (dry-run: the rows that differ, against the advisories as they are now).
 */
export async function backfillFindingSeverity(
  db: Db,
  apply: boolean,
  batch = SEVERITY_BACKFILL_BATCH
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM project_findings p JOIN osv_advisories a ON a.id = p."advisoryId"
      WHERE p.severity IS DISTINCT FROM ${FINDING_SEVERITY}`;
    return Number(rows[0].n);
  }
  let count = 0;
  let after = '';
  for (;;) {
    const window = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM project_findings WHERE id > ${after} ORDER BY id LIMIT ${batch}`;
    if (window.length === 0) break;
    after = window[window.length - 1].id;
    count += await db.$executeRaw`
      WITH t AS (
        SELECT p.id, ${FINDING_SEVERITY}::smallint AS severity
        FROM project_findings p JOIN osv_advisories a ON a.id = p."advisoryId"
        WHERE p.id >= ${window[0].id} AND p.id <= ${after}
          AND p.severity IS DISTINCT FROM ${FINDING_SEVERITY}
        FOR UPDATE OF p SKIP LOCKED)
      UPDATE project_findings p SET severity = t.severity FROM t WHERE p.id = t.id`;
    if (window.length < batch) break;
  }
  return count;
}

export interface SeverityBackfillResult {
  /** Advisories whose stored severity differs from the one computed from `raw` (written with --apply). */
  advisories: number;
  /** Findings whose copied rank differs from their advisory's (written with --apply; a dry-run counts against the
   *  advisories as they are now, before their own backfill). */
  findings: number;
}

/**
 * `severity` (ADR-0023 section 5): the advisories pass, then the findings pass. Safe to run more than once. Dry-run counts
 * the rows that differ; with `apply` the counts are the rows written, which leave out the rows skipped as held by another
 * writer (CRO-5), so the check that the backfill is complete is a dry-run that reports 0 and 0.
 */
export async function backfillSeverity(
  db: Db,
  apply: boolean,
  batch = SEVERITY_BACKFILL_BATCH
): Promise<SeverityBackfillResult> {
  const advisories = await backfillAdvisorySeverity(db, apply, batch);
  const findings = await backfillFindingSeverity(db, apply, batch);
  return { advisories, findings };
}

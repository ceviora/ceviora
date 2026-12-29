/**
 * Re-match (ADR-0023 section 5): after an OSV sync run, match the advisories that run stored or updated against the
 * dependency sets that are in use now, and close findings that no longer hold.
 *
 * One job per run (`runId`). Its advisories are the ones with `syncedAt >= run.startedAt` (the sync stamps `syncedAt`
 * with the start of its run), read 1000 at a time. For each batch:
 *
 * - new matches: the (ecosystem, name) of the advisory's current ranges and versions are joined with the components of
 *   the sets of the heads seen in the last 30 days, matched with the pure matcher (match.ts), and upserted into
 *   `project_findings` (unique per project, advisory and package version). A new finding has `notifiedAt = NULL`; a
 *   resolved one that matches again is reopened (`openedAt = now`, `notifiedAt` kept). The notification worker is only signalled (`enqueueFindingNotify`) after the commit.
 * - R2: the open findings of these advisories are evaluated again: advisory withdrawn, or the matcher no longer finds
 *   the version affected, resolves the finding.
 * R2 is read in pages ordered by project and written one project at a time, so a batch holds at most a page (1,000) of stale ids. New
 * matches are written as they are matched, in chunks of one light group (whose work adds up to one match's evaluation
 * limit) or one heavy project, so a batch holds one chunk's findings, not those of the whole batch. Every project is written in its own transaction under the project lock (findings.ts), so a CI check or the
 * retention job on the same project cannot interleave with it. After the last batch, R1 runs once for each project the
 * run touched.
 *
 * Only after the last batch is `osv_sync_runs.rematchedAt` set. A job that dies half way leaves it NULL and is run
 * again by the sweep; running a run twice gives the same findings (the upsert changes nothing that is already open).
 */
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { enqueueFindingNotify } from './notify-queue';
import {
  FINDING_SEVERITY,
  reopenFindings,
  resolveFindingsById,
  R1_READ_TIMEOUT_MS,
  RESOLVE_VANISHED_BATCH,
  resolveVanishedFindings,
  withProjectLock,
} from './findings';
import { matchComponents, type AdvisoryRecord, type Finding } from './match';
import {
  BatchMatcher,
  matchHeads,
  matchRowsByProject,
  type HeadRow,
  type MatchSettings,
} from './rematch-heads';
import { REMATCH_HEAD_WINDOW_MS } from './rematch-window';

export const REMATCH_ADVISORY_BATCH = 1000;
/** Rows per statement when upserting or reading findings. */
const ROW_BATCH = 1000;

export function rematchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SUPPLY_CHAIN_REMATCH_ENABLED'] === 'true';
}

export interface RematchOptions {
  now?: () => Date;
  advisoryBatchSize?: number;
  /** Rows per statement, the evaluation limit and the other sizes of a match (tests only; see rematch-heads.ts). */
  match?: MatchSettings;
  /** Page size of the R2 listing of projects (tests only; default 5,000). */
  projectPage?: number;
  /** A project with more open findings of a batch than this is read one advisory at a time (tests only; default 20,000). */
  pairReadAbove?: number;
}

export interface RematchResult {
  runId: string;
  /** `noop`: the run is unknown, still running, skipped, or already re-matched. */
  outcome: 'rematched' | 'noop';
  advisories: number;
  opened: number;
  reopened: number;
  resolved: number;
  /** Projects whose R1 failed twice (the run is still re-matched: every check and the retention job evaluate R1 again). */
  vanishedFailed: number;
}

type Db = PrismaClient;

/** Finished runs that have not been re-matched, oldest first. `skipped` runs stored nothing; `running` ones are not done. */
export async function findRunsToRematch(
  db: Pick<PrismaClient, '$queryRaw'>,
  limit = 50
): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM osv_sync_runs
    WHERE "rematchedAt" IS NULL AND status NOT IN ('skipped', 'running')
    ORDER BY "startedAt", id
    LIMIT ${limit}`;
  return rows.map(r => r.id);
}

async function loadAdvisories(
  db: Db,
  ids: string[]
): Promise<Map<string, AdvisoryRecord>> {
  const rows = await db.osvAdvisory.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      isMalicious: true,
      withdrawn: true,
      summary: true,
      aliases: true,
      versions: { select: { ecosystem: true, name: true, version: true } },
      ranges: {
        select: {
          ecosystem: true,
          name: true,
          rangeType: true,
          introduced: true,
          fixed: true,
          lastAffected: true,
        },
      },
    },
  });
  return new Map(rows.map(r => [r.id, r]));
}

export type { HeadRow };

/**
 * The limits of one match (ADR-0023 section 7) per project, the same rule as a CI check: a project whose heads hold
 * too many variants of a package has its vulnerable advisories left out of this batch, and its malicious ones matched
 * against the cheapest components that fit (planMatch) or the first findings that fit, never left out whole. The other projects of the batch are
 * matched as before, and a left-out finding is not resolved: R2 only closes an open finding that no longer holds.
 * Takes all rows at once. Production does not call it: the re-match reads and matches projects in bounded statements
 * (rematch-heads.ts). It stays as a wrapper over the same matcher, for the tests that give it rows directly.
 */
export function matchWithinProjectLimits(
  rows: readonly HeadRow[],
  advisories: AdvisoryRecord[],
  settings: MatchSettings = {}
): Map<string, Finding[]> {
  const matcher = new BatchMatcher(advisories, settings);
  matchRowsByProject(rows, matcher);
  return matcher.done();
}

export interface OpenFindingRow {
  id: string;
  projectId: string;
  advisoryId: string;
  ecosystem: string;
  name: string;
  version: string;
}

/** The unique key of a finding inside one project (the `@@unique` of ProjectFinding, without `projectId`). */
export interface FindingKeyInProject {
  advisoryId: string;
  ecosystem: string;
  name: string;
  version: string;
}

const START_KEY: FindingKeyInProject = {
  advisoryId: '',
  ecosystem: '',
  name: '',
  version: '',
};

/** Projects listed per statement (ids only, so a batch holds at most this many ids of projects). */
const PROJECT_PAGE = 5000;
/**
 * A project listed with at most this many open findings of the batch is read with the advisories as a list, for at most
 * this many rows (a page may be sorted by the planner, but over a bounded number of rows even if the project has grown
 * since it was listed, SEC-22). After that, and from the start for a project listed with more, it is read one advisory
 * at a time (below).
 */
const PAIR_READ_ABOVE = 20_000;

/**
 * The projects (after `after`, in id order, a page) that have an open finding of these advisories, with how many.
 * SEC-13: R2 is read one project at a time, so that a page's cost does not depend on how many open findings other
 * projects have. The count only chooses how the project is read; it is not used for anything else.
 */
export function openFindingProjectsPage(
  db: Db,
  advisoryIds: string[],
  after: string,
  limit: number = PROJECT_PAGE
): Promise<Array<{ projectId: string; n: number }>> {
  // The table is spelled with quotes on purpose: rematch-stream.db.test.ts counts page reads by the text
  // `FROM project_findings` in a raw query, and this enumeration is not a page read (it lists projects)
  return db.$queryRaw<Array<{ projectId: string; n: number }>>`
    SELECT "projectId", count(*)::int AS n FROM "project_findings"
    WHERE "advisoryId" = ANY(${advisoryIds}::text[]) AND "resolvedAt" IS NULL AND "projectId" > ${after}
    GROUP BY "projectId" ORDER BY "projectId" LIMIT ${limit}`;
}

/**
 * Whether the project has at most `limit` open findings in all (of any advisory), counting no further than `limit` + 1
 * of them, so the read is bounded. CRO-1: this is what the list read (`openFindingsPage`) is gated on, because the
 * planner is free to read the project's open findings through (projectId, resolvedAt) and sort them for every page,
 * and then a page costs the project's total number of open findings, not those of the batch (a project with a million
 * open findings of other advisories took 3 s for 20 pages of a batch with 20,000 of its own, against 0.15 s). Under
 * `limit` that plan is bounded by the page-count cap of the caller; above it the project is read one advisory at a time,
 * which has no such plan. The table is quoted for the same reason as the listing of the projects: not a page read.
 */
export async function openFindingsWithin(
  db: Db,
  projectId: string,
  limit: number
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM "project_findings" WHERE "projectId" = ${projectId} AND "resolvedAt" IS NULL LIMIT ${limit + 1}
    ) AS t`;
  return (rows[0]?.n ?? 0) <= limit;
}

/**
 * The open findings of these advisories in one project after `after` in unique key order, a page of them. SEC-13: the
 * statement is spelled so that the planner can read the unique index (projectId, advisoryId, ecosystem, name, version)
 * from the cursor on and stop at the LIMIT, but it is not made to: the planner may also read the project's open
 * findings through (projectId, resolvedAt) and sort them (an Incremental Sort, presorted by `projectId` only, or a
 * Sort), and then a page reads all the open findings of the project, those of other advisories too (CRO-1: a project
 * with a million open findings outside the batch took about 165 ms a page, 1.04 million rows). That is why the caller
 * reads a project with this statement only if it has at most `pairReadAbove` open findings in all (`openFindingsWithin`):
 * the worst plan reads at most that many rows a page, over at most `pairReadAbove / ROW_BATCH` pages.
 *
 * What each part of the spelling was measured to do (rematch-open-findings-layout.db.test.ts is the
 * test that asserts the first three, on a table whose layout is not the key order):
 *
 * 1. The leading column of the row comparison is `projectId`, and `advisoryId` is not usable as an index condition.
 *    A cursor of the four columns of the key without it lets the planner pick `advisoryId_idx` (`advisoryId >= x`), and
 *    it then reads the batch's advisories of the other projects too (the old statement failed the test: 29,001 rows
 *    read for a project with 20,000 open findings).
 * 2. There is no equality on the project (`"projectId" <= ` only closes the range from above), so the whole row
 *    comparison is the lower bound of the index scan. With an equality, the plan depends on where the project's id sorts:
 *    either the btree is walked from the start of the project for every page (700 to 970 buffers for a middle page of
 *    the test's table, against 275), or the planner reads the open findings through (projectId, resolvedAt) and sorts
 *    them (350 to 450 buffers, which the test's bound does not catch).
 * 3. The cursor is `>=` and the row of the cursor itself is removed with `IS DISTINCT FROM`, instead of a `>`. With `>`
 *    and a project whose id sorts late, the planner chose (projectId, resolvedAt) and a Sort (reading all the project's
 *    open findings, 20,000 rows where this reads 7,000 at most) in the test's table.
 * 4. `"advisoryId" COLLATE "C" = ANY(...)` is not an index condition. It was kept from the candidates that were
 *    measured (it keeps the column's statistics in the estimate; the database's collation is deterministic, so equality
 *    means the same with or without it), but no test fails without it: do not rely on it.
 *
 * Accepted trade-offs: the scan walks the project's own rows that are outside the batch up to the end of the project's
 * range (a page after the cursor is still bounded by the LIMIT in the batch's matches, the walk over the rest is not),
 * and, when the planner reads the unique index instead of `project_findings_open_key` (it may; with the partial index
 * present it usually reads that one, which holds open rows only), the project's own resolved rows in the range are read
 * and discarded. Both are bounded by the project's own size, never by that of other projects. `rematch-open-findings-plan.db.test.ts` asserts the rows read and
 * `rematch-open-findings-gate.db.test.ts` the gate.
 */
export function openFindingsPage(
  db: Db,
  projectId: string,
  advisoryIds: string[],
  after: FindingKeyInProject
): Promise<OpenFindingRow[]> {
  return db.$queryRaw<OpenFindingRow[]>`
    SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
    WHERE ("projectId", "advisoryId", ecosystem, name, version)
        >= (${projectId}, ${after.advisoryId}, ${after.ecosystem}, ${after.name}, ${after.version})
      AND "projectId" <= ${projectId}
      AND ("advisoryId", ecosystem, name, version)
        IS DISTINCT FROM (${after.advisoryId}, ${after.ecosystem}, ${after.name}, ${after.version})
      AND "advisoryId" COLLATE "C" = ANY(${advisoryIds}::text[]) AND "resolvedAt" IS NULL
    ORDER BY "projectId", "advisoryId", ecosystem, name, version LIMIT ${ROW_BATCH}`;
}

/**
 * The advisories (of these) that have an open finding in the project, from `fromAdvisory` (included) on, in order: what
 * a large project is read by. The bound lets a project that was read with the list for a while go on from there.
 * One probe of the unique index per advisory of the batch (an `EXISTS`, which stops at the first open row), so the read
 * costs about one row per advisory, whatever the project holds. The earlier statement (`SELECT DISTINCT` over the
 * project's matching rows) read every matching open row to return at most a batch of ids: 271 ms and 174,000 buffers
 * for a project with 1 million open findings over 50 advisories, and a bitmap scan over (projectId, resolvedAt) that
 * read about 1 million rows outside the batch (150 to 250 ms) with a batch of hundreds of advisories. Both are now under
 * 1 ms. The probe is usually planned on the partial index `project_findings_open_key` (open rows only, an Index Only
 * Scan), so an advisory of the batch that has no open row costs the same few buffers however many resolved rows the
 * project holds (3 advisories with no open row in a project of 200,000 resolved rows: 30.8 ms and 38,632 buffers on the
 * unique index, 0.1 ms and 12 buffers on `project_findings_open_key`). Without that index the probe walks those resolved
 * rows (and `pnpm db:preflight` checks that the index exists before a deploy). Not guaranteed: for an advisory that is
 * common in other projects the planner can read `advisoryId_idx` with the project as a Filter (statistics decide; see
 * rematch-advisory-reads.db.test.ts and the tracked issue).
 */
export function openFindingAdvisories(
  db: Db,
  projectId: string,
  advisoryIds: string[],
  fromAdvisory = ''
): Promise<Array<{ advisoryId: string }>> {
  // The table is quoted for the same reason as in the listing of the projects: rematch-stream.db.test.ts counts the page
  // reads by the text `FROM project_findings`, and the read of the advisories of a project is told from the others by the
  // text `SELECT DISTINCT "advisoryId"` and from the group read by the text `unnest(` (rematch-open-findings-pair-read and
  // rematch-read-shape): keep these spellings (hence UNNEST in capitals here)
  return db.$queryRaw<Array<{ advisoryId: string }>>`
    SELECT DISTINCT "advisoryId" FROM (
      SELECT a.id AS "advisoryId" FROM UNNEST(${advisoryIds}::text[]) AS a(id)
      WHERE a.id >= ${fromAdvisory}
        AND EXISTS (
          SELECT 1 FROM "project_findings" f
          WHERE f."projectId" = ${projectId} AND f."advisoryId" = a.id AND f."resolvedAt" IS NULL
        )
    ) AS advisories
    ORDER BY "advisoryId"`;
}

/**
 * The open findings of one advisory in one project after `after` in (ecosystem, name, version) order, a page of them.
 * The project and the advisory are both equalities, so the unique index can give the order and a page costs the same
 * at every position (SEC-18: one project with a million open findings spread over 50 advisories took 37 s a batch
 * through `openFindingsPage`). That is what the planner can do, not what it is made to do: nothing forbids it from
 * choosing `advisoryId_idx` and a top-N Sort of the matches instead. The partial index `project_findings_open_key`
 * (open rows only, the unique key columns) is what makes a large project's page an index range without a Sort; a
 * project of a few rows is read through an index that leads with projectId (this one, or occasionally
 * (projectId, isMalicious, acknowledgedAt)), possibly as a bitmap with a small Sort, and reads only its own rows.
 */
export function openFindingsPageOfAdvisory(
  db: Db,
  projectId: string,
  advisoryId: string,
  after: Omit<FindingKeyInProject, 'advisoryId'>
): Promise<OpenFindingRow[]> {
  return db.$queryRaw<OpenFindingRow[]>`
    SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
    WHERE "projectId" = ${projectId} AND "advisoryId" = ${advisoryId} AND "resolvedAt" IS NULL
      AND (ecosystem, name, version) > (${after.ecosystem}, ${after.name}, ${after.version})
    ORDER BY ecosystem, name, version LIMIT ${ROW_BATCH}`;
}

/**
 * The open findings of these advisories in several small projects, at most a page and one row more. The projects are
 * packed so that their open findings (counted when they were listed) add up to at most one page, so this is the whole
 * read of the group, not a keyset: more than a page of rows means the group has grown since the listing, and its
 * projects are read one by one instead (the extra row is how a group of exactly a page is told from one that grew).
 * SEC-23: one LATERAL per project, so that a read does not go over the open findings of the other projects of the batch's
 * advisories (the planner chose (projectId, resolvedAt) and went over every open finding of the group's projects when
 * this was one `ANY` over both).
 *
 * Each project is read through the partial index `project_findings_open_key` (open rows only, in key order), which has to
 * exist before this statement is deployed (`pnpm db:preflight`; without it this is slower than the statement it
 * replaced). The gate `s` counts the project's open findings, any advisory, up to `3 * batch + 1` of them. A project with
 * at most `3 * batch` open findings is read whole (at most `3 * batch + 1` rows of that project are asked for) and the
 * batch's advisories are kept (`COLLATE "C"`, as in `openFindingsPage`). A bigger project is read by one probe of the
 * index per advisory of the batch (equality on the project and the advisory, so a page of one advisory is the same at
 * every position, and an advisory with no open row costs a descent), whatever the project holds before or after the
 * batch's advisories. That is what fixes the projects that the single `ANY` read badly: a project with a million open
 * findings of advisories that sort before the batch's (273 to 307 ms and 473,586 buffers with a batch of 200, the planner
 * walking the unique index in order with the advisory as a Filter), and, with `project_findings_open_key` in place, a
 * project with many open findings of the batch's advisories, which the `ANY` read gathered whole and sorted (a million
 * open findings over 50 advisories: 956 ms, 1,000,000 rows; 200,000 over 4: 184 ms). Measured on a table of 15 million
 * rows they read about 1,600 rows and 300 to 900 buffers in 1 ms or less; a group with a project of 300,000 resolved
 * findings (the test's table, 50 advisories) read 6,014 rows, against 82,522 on the unique index.
 *
 * What the plan is made to do, and what it is not. The gate and the whole read give `projectId` as a range (`>=` and `<=`
 * the same value) and order by `("projectId", "advisoryId", ...)`: `advisoryId_idx` cannot give that order. Of the indexes that can (the
 * partial `project_findings_open_key` and the unique key), the planner usually picks the partial one, whose predicate
 * matches; it reads from the start of the project and stops at the limit. With the equality and an order
 * by `"advisoryId"` the planner could also read `advisoryId_idx` in order with the project as a Filter, because it expects
 * a `LIMIT` of 601 to stop early (about 19,000 rows a project on average); a project of 20 open rows then went over the
 * whole index, once per project (480,200 rows removed by the filter, loops 11, 860 ms for a group of 11 on a table of
 * 480,000 rows; the old statement read 1,982,420 rows there). The range is what rules that plan out, and
 * `rematch-group-read-open-key.db.test.ts` pins it on a table that is clustered by `advisoryId_idx`, where that plan
 * is the planner's choice. What is not pinned: the probes (a common advisory can make the planner read `advisoryId_idx`
 * with the project as a Filter, or a bitmap with a small Sort), and which index serves a small project when the table
 * is another size. What it costs: a small project is read twice (the count, then the rows), up to `3 * batch + 1` rows
 * each time, so a group of small projects reads about twice the rows of the `ANY` read (q50 at 200 advisories: 2,000
 * against 1,000, in a thirtieth of the buffers: 1,357 against 41,000), and a group of small projects of which none has a
 * row in the batch costs the probes (20 projects, 200 advisories: 12.4 ms against 9.3).
 *
 * `advisoryIds` must hold no duplicates (a probed advisory listed twice returns its rows twice); the caller passes the ids
 * of a set.
 *
 * The rows of one project come in (advisoryId, ecosystem, name, version) order when it is read whole,
 * and in the order of `advisoryIds` and then (ecosystem, name, version) when it is probed; the projects are not
 * ordered. No order is needed for correctness (the caller dispatches the rows per project, and the set of closed ids does
 * not depend on their order). Keep the spellings that rematch-stream.db.test.ts and rematch-read-shape.db.test.ts read the
 * statements by (`FROM project_findings` for a page read, `unnest(` for the group read): the table is not quoted here.
 */
export function openFindingsOfProjects(
  db: Db,
  projectIds: string[],
  advisoryIds: string[]
): Promise<OpenFindingRow[]> {
  return db.$queryRaw<OpenFindingRow[]>`
    SELECT f.id, f."projectId", f."advisoryId", f.ecosystem, f.name, f.version
    FROM unnest(${projectIds}::text[]) AS p(id)
    CROSS JOIN LATERAL (
      SELECT count(*) > 3 * cardinality(${advisoryIds}::text[]) AS big
      FROM (SELECT 1 FROM project_findings
            WHERE "projectId" >= p.id AND "projectId" <= p.id AND "resolvedAt" IS NULL
            ORDER BY "projectId", "advisoryId"
            LIMIT 3 * cardinality(${advisoryIds}::text[]) + 1) z
    ) s
    CROSS JOIN LATERAL (
      (SELECT o.id, o."projectId", o."advisoryId", o.ecosystem, o.name, o.version
       FROM (SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
             WHERE NOT s.big AND "projectId" >= p.id AND "projectId" <= p.id AND "resolvedAt" IS NULL
             ORDER BY "projectId", "advisoryId", ecosystem, name, version LIMIT 3 * cardinality(${advisoryIds}::text[]) + 1) o
       WHERE o."advisoryId" COLLATE "C" = ANY(${advisoryIds}::text[]))
      UNION ALL
      (SELECT g.* FROM unnest(${advisoryIds}::text[]) AS a(id)
        CROSS JOIN LATERAL (
          SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
          WHERE s.big AND "projectId" = p.id AND "advisoryId" = a.id AND "resolvedAt" IS NULL
          ORDER BY ecosystem, name, version LIMIT ${ROW_BATCH + 1}) g
        LIMIT ${ROW_BATCH + 1})
      LIMIT ${ROW_BATCH + 1}
    ) f
    LIMIT ${ROW_BATCH + 1}`;
}

/** Whether the advisory still affects the finding's version (a withdrawn or unknown advisory does not). */
function stillHolds(
  f: OpenFindingRow,
  advisories: Map<string, AdvisoryRecord>
): boolean {
  const advisory = advisories.get(f.advisoryId);
  return (
    advisory !== undefined &&
    !advisory.withdrawn &&
    matchComponents(
      [{ ecosystem: f.ecosystem, name: f.name, version: f.version }],
      [advisory]
    ).length > 0
  );
}

/** Resolves findings of one project in its own transaction under the project lock, and counts them. */
async function resolveStaleOf(
  state: RunState,
  projectId: string,
  ids: string[],
  batchNow: Date
): Promise<void> {
  if (ids.length === 0) return;
  state.result.resolved += await withProjectLock(state.db, projectId, tx =>
    resolveFindingsById(tx, projectId, ids, batchNow)
  );
}

/**
 * R2 of one project: its open findings of these advisories are read in pages in unique key order, and the stale ones
 * are closed a page (1,000) of ids at a time, each in one transaction under the project lock. The list of advisories
 * is read with `openFindingsPage` only for a project that had at most `pairReadAbove` open findings of the batch when it
 * was listed and has at most `pairReadAbove` open findings in all (CRO-1, `openFindingsWithin`), and only for
 * `pairReadAbove` rows (SEC-22: the count can be out of date, and a project that has grown must not be read
 * to the end with the list, where a page costs more at every position). After that, or from the start for a larger
 * project, it is read one advisory at a time with `openFindingsPageOfAdvisory`, going on from the last row read (the
 * same order: advisory, ecosystem, name, version, and every row once).
 */
async function resolveStaleInProject(
  state: RunState,
  advisories: Map<string, AdvisoryRecord>,
  advisoryIds: string[],
  project: { projectId: string; n: number },
  batchNow: Date
): Promise<void> {
  const { projectId } = project;
  let ids: string[] = [];
  const take = async (page: OpenFindingRow[]): Promise<void> => {
    if (page.length > 0) state.touched.add(projectId);
    for (const f of page) {
      if (stillHolds(f, advisories)) continue;
      ids.push(f.id);
      // One project can have very many: a transaction closes at most a page of them (a repeat is a no-op, see the SQL)
      if (ids.length >= ROW_BATCH) {
        await resolveStaleOf(state, projectId, ids, batchNow);
        ids = [];
      }
    }
  };
  let after = START_KEY;
  let finished = false;
  if (
    project.n <= state.pairReadAbove &&
    (await openFindingsWithin(state.db, projectId, state.pairReadAbove))
  ) {
    const maxPages = Math.max(1, Math.ceil(state.pairReadAbove / ROW_BATCH));
    for (let pages = 0; pages < maxPages; pages++) {
      const page = await openFindingsPage(
        state.db,
        projectId,
        advisoryIds,
        after
      );
      await take(page);
      if (page.length < ROW_BATCH) {
        finished = true;
        break;
      }
      after = page[page.length - 1]!;
    }
  }
  if (!finished) {
    for (const { advisoryId } of await openFindingAdvisories(
      state.db,
      projectId,
      advisoryIds,
      after.advisoryId
    )) {
      // The advisory the list stopped in goes on after its last row; the later ones start at their first
      let from =
        advisoryId === after.advisoryId
          ? {
              ecosystem: after.ecosystem,
              name: after.name,
              version: after.version,
            }
          : { ecosystem: '', name: '', version: '' };
      for (;;) {
        const page = await openFindingsPageOfAdvisory(
          state.db,
          projectId,
          advisoryId,
          from
        );
        await take(page);
        if (page.length < ROW_BATCH) break;
        from = page[page.length - 1]!;
      }
    }
  }
  await resolveStaleOf(state, projectId, ids, batchNow);
}

/**
 * Closes the stale ones among the rows of one project that were already read (a page at a time, as in
 * `resolveStaleInProject`).
 */
async function closeStaleRows(
  state: RunState,
  advisories: Map<string, AdvisoryRecord>,
  projectId: string,
  rows: OpenFindingRow[],
  batchNow: Date
): Promise<void> {
  if (rows.length > 0) state.touched.add(projectId);
  let ids: string[] = [];
  for (const f of rows) {
    if (stillHolds(f, advisories)) continue;
    ids.push(f.id);
    if (ids.length >= ROW_BATCH) {
      await resolveStaleOf(state, projectId, ids, batchNow);
      ids = [];
    }
  }
  await resolveStaleOf(state, projectId, ids, batchNow);
}

/**
 * Small projects, packed in id order so that their open findings add up to at most one page, are read together with
 * one statement (5,000 projects with 20 open findings each would otherwise be 5,000 statements), and then closed one
 * project at a time, each in its own guarded call. A group read that fails or returns more than a page is not trusted: its
 * projects are read one by one, so that a failure is the failure of its project.
 */
async function resolveStaleGroup(
  state: RunState,
  advisories: Map<string, AdvisoryRecord>,
  advisoryIds: string[],
  group: Array<{ projectId: string; n: number }>,
  batchNow: Date
): Promise<void> {
  const single = (project: { projectId: string; n: number }) =>
    guarded(state, project.projectId, () =>
      resolveStaleInProject(state, advisories, advisoryIds, project, batchNow)
    );
  if (group.length === 1) return single(group[0]!);
  let rows: OpenFindingRow[] | null = null;
  try {
    rows = await openFindingsOfProjects(
      state.db,
      group.map(g => g.projectId),
      advisoryIds
    );
  } catch (error) {
    // Not a failure of a project: its projects are read one by one below, and a failure there is theirs
    logger.warn(
      'Supply-chain re-match: a group read failed, reading by project',
      {
        metadata: {
          runId: state.result.runId,
          groupSize: group.length,
          ...errorKind(error),
        },
      }
    );
    rows = null;
  }
  // More than a page: the group has grown since it was listed (a group of exactly a page is a whole read)
  if (rows === null || rows.length > ROW_BATCH) {
    for (const project of group) await single(project);
    return;
  }
  const byProject = new Map<string, OpenFindingRow[]>();
  for (const f of rows) {
    const list = byProject.get(f.projectId);
    if (list) list.push(f);
    else byProject.set(f.projectId, [f]);
  }
  for (const { projectId } of group)
    await guarded(state, projectId, () =>
      closeStaleRows(
        state,
        advisories,
        projectId,
        byProject.get(projectId) ?? [],
        batchNow
      )
    );
}

/**
 * R2: the open findings of these advisories that no longer hold are resolved, project by project (the projects with
 * such a finding are listed in id order, a page at a time, with how many each has). A project with more than a page of
 * them is read alone, in unique key order (by advisory after `pairReadAbove` rows); smaller ones are packed
 * into groups of one page and read with one statement. So at most a page (1,000) of stale ids is held, and one
 * transaction closes at most a page of them. Every project with an open finding of these advisories is marked as
 * touched, so that R1 is evaluated for it as well. The stale findings are open ones and the matches of the batch are
 * new or resolved ones, so writing these first gives the same result as writing them together. A project that gets its
 * first open finding of these advisories after its page was listed is not read here: that finding was written by a
 * check or a re-match that already used the current advisories.
 */
async function resolveStale(
  state: RunState,
  advisories: Map<string, AdvisoryRecord>,
  batchNow: Date
): Promise<void> {
  const advisoryIds = [...advisories.keys()];
  let afterProject = '';
  for (;;) {
    const projects = await openFindingProjectsPage(
      state.db,
      advisoryIds,
      afterProject,
      state.projectPage
    );
    let group: Array<{ projectId: string; n: number }> = [];
    let rows = 0;
    const flush = async (): Promise<void> => {
      if (group.length > 0)
        await resolveStaleGroup(
          state,
          advisories,
          advisoryIds,
          group,
          batchNow
        );
      group = [];
      rows = 0;
    };
    for (const project of projects) {
      if (project.n > ROW_BATCH) await flush();
      else if (rows + project.n > ROW_BATCH) await flush();
      group.push(project);
      rows += project.n;
      if (project.n > ROW_BATCH) await flush();
    }
    await flush();
    if (projects.length < state.projectPage) break;
    afterProject = projects[projects.length - 1]!.projectId;
  }
}

/**
 * Writes findings: resolved ones that match again are reopened (shared rule, findings.ts); new ones are inserted; an
 * open one whose advisory changed `isMalicious` or its severity rank follows it (the other columns of an open finding
 * are left alone).
 * Returns how many were created and how many reopened.
 */
async function upsertFindings(
  tx: Prisma.TransactionClient,
  projectId: string,
  findings: Finding[],
  now: Date
): Promise<{ opened: number; reopened: number }> {
  let opened = 0;
  let reopened = 0;
  for (let i = 0; i < findings.length; i += ROW_BATCH) {
    const chunk = findings.slice(i, i + ROW_BATCH);
    reopened += await reopenFindings(tx, projectId, chunk, now);
    const rows = await tx.$queryRaw<Array<{ created: boolean }>>`
      INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "isMalicious", "firstSeenAt", "openedAt", severity)
      SELECT gen_random_uuid()::text, ${projectId}, f."advisoryId", f.ecosystem, f.name, f.version, f."isMalicious", ${now}::timestamp, ${now}::timestamp,
             -- the advisory's rank at this write, for the inbox order only (ADR-0023 section 5)
             ${FINDING_SEVERITY}
      FROM unnest(${chunk.map(f => f.advisoryId)}::text[], ${chunk.map(f => f.ecosystem)}::text[],
                  ${chunk.map(f => f.name)}::text[], ${chunk.map(f => f.version)}::text[],
                  ${chunk.map(f => f.isMalicious)}::boolean[])
        AS f("advisoryId", ecosystem, name, version, "isMalicious")
      LEFT JOIN osv_advisories a ON a.id = f."advisoryId"
      ON CONFLICT ("projectId", "advisoryId", ecosystem, name, version) DO UPDATE
        SET "isMalicious" = EXCLUDED."isMalicious",
            severity = EXCLUDED.severity,
            -- an acknowledgement given while the finding was not malicious does not cover a malicious one (SEC-1)
            "acknowledgedAt" = CASE WHEN EXCLUDED."isMalicious" THEN NULL ELSE project_findings."acknowledgedAt" END,
            "acknowledgedById" = CASE WHEN EXCLUDED."isMalicious" THEN NULL ELSE project_findings."acknowledgedById" END
        WHERE project_findings."isMalicious" IS DISTINCT FROM EXCLUDED."isMalicious"
           OR project_findings.severity IS DISTINCT FROM EXCLUDED.severity
      RETURNING (xmax = 0) AS created`;
    opened += rows.filter(r => r.created).length;
  }
  return { opened, reopened };
}

/** What one run accumulates over its batches. */
interface RunState {
  db: Db;
  result: RematchResult;
  /** Projects whose findings this run looked at or wrote: R1 runs for each of them once, after the last batch. */
  touched: Set<string>;
  signals: Array<Promise<boolean>>;
  /** The first R2 or upsert failure of each failed project, in the order they happened (see `guarded`). */
  failures: Array<{ projectId: string; error: unknown }>;
  /** Failed projects in a row, with no project read or written between them. */
  consecutiveFailures: number;
  projectPage: number;
  pairReadAbove: number;
}

/** A run stops early after this many failed projects in a row, or this many different ones in all (R2 and upsert, not R1). */
export const MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_FAILED_PROJECTS = 20;

/** The name and code of an error, for the log: never its message, which can carry values of the database. */
function errorKind(error: unknown): { errorName: string; errorCode?: string } {
  const e = error as { name?: unknown; code?: unknown } | null;
  return {
    errorName: typeof e?.name === 'string' ? e.name : typeof error,
    ...(typeof e?.code === 'string' ? { errorCode: e.code } : {}),
  };
}

/**
 * Runs the R2 read-and-close or the upsert of one project. A failure is collected and the other projects go on (one
 * broken project must not hold back the ones after it in id order); the run still fails at the end, with the first
 * collected error, because a skipped project would lose new findings for good. The run stops early (throws that first
 * error) after MAX_CONSECUTIVE_FAILURES projects in a row or MAX_FAILED_PROJECTS different ones in all: that is a
 * system failure, not one project.
 *
 * A project that has failed once is skipped in the rest of the run (its later batches are not tried): the run is going
 * to fail anyway and the sweep does it again from the start, so trying it again could only repeat the same error, spend
 * the time of every batch on it, and count it once more. The total is therefore the number of different projects, and
 * one broken project cannot use up the cap, whatever the number of batches. A skipped project is neither a success nor
 * a failure for the consecutive count.
 */
async function guarded(
  state: RunState,
  projectId: string,
  work: () => Promise<void>
): Promise<void> {
  if (state.failures.some(f => f.projectId === projectId)) return;
  try {
    await work();
    state.consecutiveFailures = 0;
  } catch (error) {
    state.failures.push({ projectId, error });
    state.consecutiveFailures += 1;
    logger.error('Supply-chain re-match: a project failed in R2 or the write', {
      metadata: { runId: state.result.runId, projectId, ...errorKind(error) },
    });
    if (
      state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
      state.failures.length >= MAX_FAILED_PROJECTS
    )
      throw state.failures[0]!.error;
  }
}

/** A run that was not found, is not finished, or was already re-matched has nothing to do. */
function isRematchable(
  run: { status: string; rematchedAt: Date | null } | null
): boolean {
  return (
    run !== null &&
    run.rematchedAt === null &&
    run.status !== 'running' &&
    run.status !== 'skipped'
  );
}

/** Writes the new matches of one project in its own transaction under the project lock, and counts what it did. */
async function writeProject(
  state: RunState,
  projectId: string,
  upserts: Finding[],
  batchNow: Date
): Promise<void> {
  const counts = await withProjectLock(state.db, projectId, tx =>
    upsertFindings(tx, projectId, upserts, batchNow)
  );
  state.touched.add(projectId);
  // The lock's transaction has committed: tell the notification worker (it reads the rows itself). Not awaited
  // here, so that an unreachable Redis does not slow the batches; it never throws, and the worker's sweep makes
  // up for a signal that was lost
  if (counts.opened + counts.reopened > 0)
    state.signals.push(enqueueFindingNotify(projectId));
  state.result.opened += counts.opened;
  state.result.reopened += counts.reopened;
}

/**
 * One batch of advisories. R2 is read and written first, project by project (resolveStale). Then each chunk of a light
 * group or each heavy project that matchHeads settles is written at once, in one transaction per project: the batch holds
 * at most a page (1,000) of stale ids and one chunk's findings at a time.
 */
async function rematchBatch(
  state: RunState,
  advisories: Map<string, AdvisoryRecord>,
  options: RematchOptions,
  batchNow: Date
): Promise<void> {
  const cutoff = new Date(batchNow.getTime() - REMATCH_HEAD_WINDOW_MS);
  await resolveStale(state, advisories, batchNow);
  const sink = async (found: Map<string, Finding[]>): Promise<void> => {
    for (const projectId of [...found.keys()].sort())
      await guarded(state, projectId, () =>
        writeProject(state, projectId, found.get(projectId)!, batchNow)
      );
  };
  await matchHeads(
    state.db,
    [...advisories.values()],
    cutoff,
    options.match,
    sink
  );
}

/** The ids of the next batch of advisories this run stored or updated, after `cursor`. */
async function nextAdvisoryIds(
  db: Db,
  startedAt: Date,
  cursor: string,
  batchSize: number
): Promise<string[]> {
  const page = await db.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM osv_advisories
    WHERE "syncedAt" >= ${startedAt} AND id > ${cursor}
    ORDER BY id LIMIT ${batchSize}`;
  return page.map(p => p.id);
}

/** Every batch of the run's advisories, `batchSize` at a time. */
async function rematchBatches(
  state: RunState,
  startedAt: Date,
  batchSize: number,
  options: RematchOptions
): Promise<void> {
  const now = options.now ?? (() => new Date());
  let cursor = '';
  for (;;) {
    const ids = await nextAdvisoryIds(state.db, startedAt, cursor, batchSize);
    if (ids.length === 0) return;
    cursor = ids[ids.length - 1]!;
    state.result.advisories += ids.length;
    const advisories = await loadAdvisories(state.db, ids);
    await rematchBatch(state, advisories, options, now());
  }
}

/**
 * R1 once per touched project, not once per batch (a project can be in many batches). Whatever the batches wrote for a
 * version that has left every head is closed here, under the project lock.
 *
 * A project whose R1 fails does not fail the run: it is logged (`kind: 'r1-failed'`), the other projects go on, and
 * the failed ones are tried once more at the end. R1 can be left undone for one project because every check that
 * switches a head and the retention job evaluate it again. After MAX_CONSECUTIVE_FAILURES failures in a row in the
 * first pass it throws: that is the database, not one project (in the retry the projects are not neighbours, so the
 * rule does not apply; a database that is down fails the final update of the run). Returns the projects that failed twice.
 */
async function closeVanished(state: RunState, finalNow: Date): Promise<number> {
  let consecutive = 0;
  const attempt = async (projectId: string, pass: 1 | 2): Promise<boolean> => {
    try {
      state.result.resolved += await withProjectLock(state.db, projectId, tx =>
        resolveVanishedFindings(
          tx,
          [projectId],
          finalNow,
          RESOLVE_VANISHED_BATCH,
          R1_READ_TIMEOUT_MS
        )
      );
      consecutive = 0;
      return true;
    } catch (error) {
      consecutive += 1;
      logger.error(
        'Supply-chain re-match: R1 failed for a project',
        {
          metadata: {
            runId: state.result.runId,
            projectId,
            kind: 'r1-failed',
            pass,
            ...errorKind(error),
          },
        },
        error as Error
      );
      // Only the first pass can tell the database from a project: the retry tries the projects that failed, which are
      // not neighbours, so failures there are not "in a row"
      if (pass === 1 && consecutive >= MAX_CONSECUTIVE_FAILURES) throw error;
      return false;
    }
  };
  const failed: string[] = [];
  for (const projectId of [...state.touched].sort())
    if (!(await attempt(projectId, 1))) failed.push(projectId);
  consecutive = 0;
  let stillFailed = 0;
  for (const projectId of failed)
    if (!(await attempt(projectId, 2))) stillFailed += 1;
  state.result.vanishedFailed = stillFailed;
  return stillFailed;
}

/** Re-matches the advisories of one finished sync run. Safe to run again (see the file comment). */
export async function rematchRun(
  db: Db,
  runId: string,
  options: RematchOptions = {}
): Promise<RematchResult> {
  const now = options.now ?? (() => new Date());
  const batchSize = Math.max(
    1,
    options.advisoryBatchSize ?? REMATCH_ADVISORY_BATCH
  );
  const startedClock = Date.now();
  const result: RematchResult = {
    runId,
    outcome: 'noop',
    advisories: 0,
    opened: 0,
    reopened: 0,
    resolved: 0,
    vanishedFailed: 0,
  };

  try {
    const run = await db.osvSyncRun.findUnique({
      where: { id: runId },
      select: { startedAt: true, status: true, rematchedAt: true },
    });
    if (!run || !isRematchable(run)) {
      logger.info('Supply-chain re-match skipped', {
        metadata: { runId, status: run?.status ?? 'unknown' },
      });
      return result;
    }

    const state: RunState = {
      db,
      result,
      touched: new Set(),
      signals: [],
      failures: [],
      consecutiveFailures: 0,
      projectPage: Math.max(1, options.projectPage ?? PROJECT_PAGE),
      pairReadAbove: options.pairReadAbove ?? PAIR_READ_ABOVE,
    };
    // R2 and the upserts of the batches. A failed project does not stop the others (guarded), and R1 runs for the
    // projects that were touched even when the run is going to fail; the first error is thrown at the end
    let unguarded: unknown;
    try {
      await rematchBatches(state, run.startedAt, batchSize, options);
    } catch (error) {
      unguarded = error;
    }
    // What is thrown at the end: the first collected project failure; when a read of the batch failed after one (or the
    // run stopped early, which throws that same first failure), the read's error is only logged
    let fatal: unknown = unguarded;
    if (state.failures.length > 0) {
      const first = state.failures[0]!.error;
      if (unguarded !== undefined && unguarded !== first)
        logger.error(
          'Supply-chain re-match: the batch also failed in a read (the first failed project is thrown)',
          { metadata: { runId } },
          unguarded as Error
        );
      fatal = first;
      logger.error(
        'Supply-chain re-match: projects failed in R2 or the write',
        {
          metadata: {
            runId,
            failed: state.failures.length,
            projectIds: state.failures.slice(0, 20).map(f => f.projectId),
          },
        }
      );
    }
    let r1Error: unknown;
    try {
      await closeVanished(state, now());
    } catch (error) {
      r1Error = error;
    }
    if (fatal !== undefined) throw fatal;
    if (r1Error !== undefined) throw r1Error;

    // A failed signal never fails the re-match (the sweep of the notification worker finds the rows)
    await Promise.allSettled(state.signals);

    await db.$executeRaw`
      UPDATE osv_sync_runs SET "rematchedAt" = ${now()} WHERE id = ${runId} AND "rematchedAt" IS NULL`;
    result.outcome = 'rematched';
    // Counters would live in the worker, which is not scraped: the result goes to the log, and the pending-runs gauge
    // (read from the database) shows a re-match that does not finish
    logger.info('Supply-chain re-match finished', {
      metadata: { ...result, seconds: (Date.now() - startedClock) / 1000 },
    });
    return result;
  } catch (error) {
    logger.error(
      'Supply-chain re-match failed (the sweep runs it again)',
      { metadata: { runId, seconds: (Date.now() - startedClock) / 1000 } },
      error as Error
    );
    throw error;
  }
}

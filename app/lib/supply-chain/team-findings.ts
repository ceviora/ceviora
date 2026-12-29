/**
 * The findings of a team's projects, for the inbox (ADR-0023 pillar 1 and §5 "確認").
 *
 * Team boundary: only an active member of the team may read or acknowledge, and every query is narrowed by the team
 * id, so a finding of another team's project never matches. A caller who is not a member gets null / 'not-found' (the
 * route answers 404, the same as for a team that does not exist).
 *
 * What is listed: every open finding (resolvedAt IS NULL), and a malicious finding that was resolved (the version left
 * the lockfiles) but not acknowledged — removing the version does not revoke the secrets of the environments that
 * installed it.
 *
 * The unit is a vulnerable VERSION of a project (projectId, ecosystem, name, version), not a row: a version with 20
 * advisories is one item, one count, one acknowledgement. The rows (one per advisory) are folded in SQL
 * (`eligibleSql` / `groupedSql`, the one definition both the counts and the pages read).
 */
import { z } from 'zod';
import { Prisma } from '@/lib/generated/prisma/client';
import { activeRole, recordAudit } from './management';
import type { AuditContext, Db } from './management';
import { lockProject } from './findings';
import { withPlannerOff } from './planner';
import {
  relationOf,
  shownHeads,
  type DependencyRelation,
} from './dependency-heads';
import { originsOfRow, type PackageOrigins } from './origins';
import { CvssListSchema, readAdvisorySeverity, type CvssEntry } from './cvss';

export const FINDING_LIMIT = 200;
/** The advisories listed under one version (the count says how many there are). */
export const ADVISORY_LIST_LIMIT = 50;
/** A listed advisory's summary is cut to this (enough for the inbox; the full text is on osv.dev). */
export const ADVISORY_SUMMARY_MAX = 300;
/** The ids of an acknowledgement kept in its audit record. */
const AUDIT_FINDING_IDS_LIMIT = 50;

/**
 * The inbox order, as a rank (smaller first): 0 malicious not withdrawn, 1 vulnerable not withdrawn, 2 malicious
 * withdrawn, 3 vulnerable withdrawn (a withdrawn advisory needs nothing, so it is the first to be cut). Within a rank:
 * the severity key, larger first (rank 1 only: the copied `project_findings.severity` 4 to 1, then unknown as 0; the
 * other ranks are all 0; ADR-0023 section 5), then newest `openedAt`, then `id`. The expression of the rank is in `eligibleSql` (the one definition); this is only how
 * many ranks the cursor may name.
 */
const RANK_COUNT = 4;

/** Where a page stops: the sort key of its last finding. Opaque to the client (base64url of a JSON). */
const CursorSchema = z
  .object({
    r: z
      .number()
      .int()
      .min(0)
      .max(RANK_COUNT - 1),
    // The severity key of the last item: 4 to 1, 0 unknown (and every item outside rank 1). Absent in a cursor made
    // before the key existed: read as the first key of its rank (`cursorSeverity`), so items may repeat, never be skipped
    s: z.number().int().min(0).max(4).optional(),
    // 1970..9999: a year outside it is not a date this list can hold (new Date(...).toISOString() would throw)
    o: z.iso
      .datetime()
      .refine(v => Date.parse(v) >= 0 && Date.parse(v) <= 253402300799999),
    i: z.uuid(),
  })
  .strict();
export type FindingsCursor = z.infer<typeof CursorSchema>;

export const encodeFindingsCursor = (c: FindingsCursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

/** The cursor, or null when it is not one this module made (bad base64, JSON or shape). */
export function decodeFindingsCursor(raw: string): FindingsCursor | null {
  if (raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = CursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The query string of the list: `limit` 1..200 (default 200), an opaque `cursor`, a `projectId` of the team. */
export const FindingsQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(FINDING_LIMIT))
    .optional(),
  cursor: z
    .string()
    .transform((raw, ctx) => {
      const decoded = decodeFindingsCursor(raw);
      if (!decoded) ctx.addIssue({ code: 'custom', message: 'bad cursor' });
      return decoded as FindingsCursor;
    })
    .optional(),
  projectId: z.uuid().optional(),
});
export type FindingsQuery = z.infer<typeof FindingsQuerySchema>;

export interface TeamFindingView {
  id: string;
  ecosystem: string;
  name: string;
  version: string;
  isMalicious: boolean;
  openedAt: Date;
  firstSeenAt: Date;
  resolvedAt: Date | null;
  acknowledgedAt: Date | null;
  project: { id: string; name: string; slug: string };
  /** The head row's advisory (the most urgent one of the version). */
  advisory: {
    id: string;
    summary: string | null;
    withdrawn: boolean;
  };
  /** How many advisories of the version are folded into this item (those with the head's withdrawn state). */
  advisoryCount: number;
  /** Same withdrawn state as the head: malicious first, open before resolved, newest; the head is first. At most `ADVISORY_LIST_LIMIT`. */
  advisories: FindingAdvisoryRef[];
  /** How the version came into the project. Absent when the lockfile that is shown for the project does not have it. */
  dependency?: FindingDependency;
}

interface FindingDependency {
  relation: DependencyRelation;
  /** Where a version that is not direct comes from; absent when it is not recorded. */
  via?: PackageOrigins;
}

export interface FindingAdvisoryRef {
  id: string;
  summary: string | null;
  withdrawn: boolean;
  isMalicious: boolean;
  /**
   * The advisory's severity rank now (`osv_advisories.severity`, 4 Critical to 1 Low; null when unknown, malicious or
   * outside 1 to 4), and where it comes from: `ghsa` the GitHub label, `cvss` computed by Ceviora from the newest CVSS
   * vector (ADR-0023 section 5). The order of the list uses the copy on the finding, which can be older.
   */
  severity: number | null;
  severitySource: 'ghsa' | 'cvss' | null;
  /**
   * The record's CVSS vectors with the base score Ceviora computed, one per version (`[]` when none, malicious, not
   * computed yet, or not valid: each entry is checked again on the way out, the score against its vector).
   */
  cvss: CvssEntry[];
}

/**
 * The rank and its source go together (ADR-0023 section 5): both are given only when the advisory is not malicious, the
 * rank is 1 to 4 and the source is `ghsa` or `cvss`; otherwise both are null (unknown).
 */
const SEVERITY_PAIR_OK = Prisma.sql`NOT f."isMalicious" AND av.severity BETWEEN 1 AND 4
          AND av."severitySource" IN ('ghsa', 'cvss')`;

/** The advisory as the SQL gives it: `cvss` is the stored JSON, not checked yet. */
type RawAdvisoryRef = Omit<FindingAdvisoryRef, 'cvss'> & { cvss: unknown };

/** The stored CVSS list, or `[]` when it is absent or not one the writer could have stored. */
const cvssOf = (raw: unknown): CvssEntry[] => {
  const parsed = CvssListSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
};

/** The checked part of an advisory: its CVSS list, and its rank and source when they still hold. */
type CheckedSeverity = Pick<
  FindingAdvisoryRef,
  'cvss' | 'severity' | 'severitySource'
>;

/**
 * The advisory with its CVSS list checked, once per id (`memo`). A rank computed from CVSS is given only when the
 * stored pair still holds by the reader's rules (`readAdvisorySeverity`: versions newest first, the rank of the newest
 * score): a row the computation no longer matches (before the backfill) is unknown, rank and source both, so the inbox
 * never shows a rank its scores contradict (ADR-0023 section 5). A GitHub label cannot be checked from the columns and
 * is kept, whatever its CVSS list is.
 */
const checkedAdvisory = (
  a: RawAdvisoryRef,
  memo: Map<string, CheckedSeverity>
): FindingAdvisoryRef => {
  let checked = memo.get(a.id);
  if (!checked) {
    const cvss = cvssOf(a.cvss);
    if (a.severitySource === 'cvss') {
      const read = readAdvisorySeverity({
        severity: a.severity,
        severitySource: a.severitySource,
        cvss,
      });
      checked =
        read.severitySource === 'cvss'
          ? { cvss, severity: read.severity, severitySource: 'cvss' }
          : { cvss, severity: null, severitySource: null };
    } else {
      checked = {
        cvss,
        severity: a.severity,
        severitySource: a.severitySource,
      };
    }
    memo.set(a.id, checked);
  }
  return { ...a, ...checked };
};

export interface TeamFindingsResult {
  findings: TeamFindingView[];
  /** More findings follow this page (same as `nextCursor !== null`). */
  truncated: boolean;
  /** Pass as `?cursor=` for the next page; null on the last page. */
  nextCursor: string | null;
  limit: number;
  /**
   * How many VERSIONS need action, not cut by the page: malicious ones not acknowledged (open or resolved), and open
   * vulnerable ones. A version whose advisories are all withdrawn is not counted (nothing to do). Narrowed by
   * `projectId`.
   */
  counts: { malicious: number; vulnerable: number };
  /**
   * The same counts per project (only projects with at least one finding that needs action are listed), for the
   * overview's per-project table. A sibling of `counts`, not a part of it, so the shape of `counts` stays as it was.
   */
  byProject: ProjectFindingCounts[];
}

export interface ProjectFindingCounts {
  projectId: string;
  malicious: number;
  vulnerable: number;
  /**
   * The highest severity rank (4 to 1) copied on the project's vulnerable versions; absent when none is known. Only an
   * ORDER key of the overview (the copy can be older than the advisory, ADR-0023 section 5): never shown.
   */
  vulnerableSeverity?: number;
}

/**
 * The rows that need a look, for the team's live projects (narrowed to one project when `projectId` is given): every
 * open row, and a malicious row that was resolved but not acknowledged. Two reads UNIONed, each on its own index
 * ([projectId, resolvedAt] and [projectId, isMalicious, acknowledgedAt]); one OR would scan the whole table. `rank`:
 * 0 malicious not withdrawn, 1 vulnerable not withdrawn, 2 and 3 the same but withdrawn (nothing to do). The key
 * columns are read as "C" (byte order): equality is the same for every deterministic collation, and the grouping sort
 * is several times cheaper than with the locale's. Whether the advisory is withdrawn is read as a SET: the ids of the
 * withdrawn advisories (0.3 to 0.5% of the table, from the index [withdrawn, id]) are collected once per branch of
 * the statement (twice per statement) and probed by a hash, not by a primary key probe of `osv_advisories` per row (the
 * largest part of the cost of a 20 000-row team). The ids go through `unnest(ARRAY(...))` on purpose: planned as a
 * plain `IN (SELECT ...)`, the subquery is hashed only when its ROW ESTIMATE fits `work_mem`, and without statistics
 * (a fresh restore or pg_upgrade before ANALYZE) the estimate is too large, so every row is compared with the list
 * linearly (498 ms for 20 000 rows). The ARRAY has a fixed estimate, so the hash is always built. Without statistics
 * the read of the set still does not use the index (the selectivity of `withdrawn IS NOT NULL` defaults to 99.5%), so
 * each branch scans all of `osv_advisories` (45 to 82 ms) until `ANALYZE osv_advisories` runs: run it after a
 * pg_upgrade or a restore. `project_findings.advisoryId` is a foreign key (Restrict), so this equals the join it
 * replaced.
 */
const eligibleSql = (teamId: string, projectId?: string) => {
  // Driven from the team's projects, one index probe per project and branch: the planner would rather scan the whole
  // table for the open branch (most rows of the table are open), so the probe is a LATERAL with OFFSET 0 (it is not
  // pulled up into the join)
  const rows = (where: Prisma.Sql) => Prisma.sql`
    SELECT f.id, f."projectId", f.ecosystem COLLATE "C" AS ecosystem, f.name COLLATE "C" AS name,
      f.version COLLATE "C" AS version, f."advisoryId", f."isMalicious", f."openedAt", f."resolvedAt", f.withdrawn,
      (CASE WHEN f.withdrawn THEN 2 ELSE 0 END + CASE WHEN f."isMalicious" THEN 0 ELSE 1 END) AS rank,
      (CASE WHEN f.withdrawn OR f."isMalicious" THEN 0 WHEN f.severity BETWEEN 1 AND 4 THEN f.severity ELSE 0 END) AS sev
    FROM supply_chain_projects p
    CROSS JOIN LATERAL (
      SELECT f.id, f."projectId", f.ecosystem, f.name, f.version, f."advisoryId", f."isMalicious", f."openedAt",
        f."resolvedAt", f.severity, (f."advisoryId" IN (SELECT unnest(ARRAY(SELECT w.id FROM osv_advisories w WHERE w.withdrawn IS NOT NULL)))) AS withdrawn
      FROM project_findings f
      WHERE f."projectId" = p.id AND ${where}
      OFFSET 0
    ) f
    WHERE p."teamId" = ${teamId} AND p."deletedAt" IS NULL
      ${projectId ? Prisma.sql`AND p.id = ${projectId}` : Prisma.empty}`;
  return Prisma.sql`
    ${rows(Prisma.sql`f."resolvedAt" IS NULL`)}
    UNION ALL
    ${rows(Prisma.sql`f."isMalicious" AND f."acknowledgedAt" IS NULL AND f."resolvedAt" IS NOT NULL`)}`;
};

/**
 * The eligible rows folded by version (`grouped`): the group's rank is the smallest of its rows, so a version with a
 * malicious and a vulnerable advisory is one malicious item. With `head`, also the head row (rank, then open before
 * resolved, newest `openedAt`, `id`), how many rows share its withdrawn state and the ids of the first
 * `ADVISORY_LIST_LIMIT` of them in the same order (the head is the first). A group with a not-withdrawn row has a rank
 * below 2; otherwise every row of it is withdrawn, so the head's state is `rank >= 2`.
 */
const groupedSql = (
  teamId: string,
  projectId: string | undefined,
  head: boolean
) => {
  const order = Prisma.sql`e.rank, (e."resolvedAt" IS NULL) DESC, e.sev DESC, e."openedAt" DESC, e.id COLLATE "C"`;
  return Prisma.sql`
    WITH eligible AS (${eligibleSql(teamId, projectId)}),
    grouped AS (
      SELECT e."projectId", e.ecosystem, e.name, e.version, MIN(e.rank) AS rank,
        CASE WHEN MIN(e.rank) = 1 THEN COALESCE(MAX(e.sev) FILTER (WHERE e.rank = 1), 0) ELSE 0 END AS sev
        ${
          head
            ? Prisma.sql`,
        (array_agg(e.id ORDER BY ${order}))[1] AS "headId",
        (array_agg(e."openedAt" ORDER BY ${order}))[1] AS "headOpenedAt",
        CASE WHEN MIN(e.rank) < 2 THEN COUNT(*) FILTER (WHERE NOT e.withdrawn) ELSE COUNT(*) END AS "advisoryCount",
        COALESCE(
          (array_agg(e.id ORDER BY ${order}) FILTER (WHERE NOT e.withdrawn))[1:${ADVISORY_LIST_LIMIT}::int],
          (array_agg(e.id ORDER BY ${order}))[1:${ADVISORY_LIST_LIMIT}::int]
        ) AS "advisoryIds"`
            : Prisma.empty
        }
      FROM eligible e
      GROUP BY e."projectId", e.ecosystem, e.name, e.version
    )`;
};

/**
 * The counts per project over `grouped` (a version counts once, by its rank): the one definition, read by
 * `countTeamFindingsByProject` and by the page.
 */
const countsSql = Prisma.sql`
  SELECT g."projectId",
    (COUNT(*) FILTER (WHERE g.rank = 0))::int AS malicious,
    (COUNT(*) FILTER (WHERE g.rank = 1))::int AS vulnerable,
    COALESCE(MAX(g.sev) FILTER (WHERE g.rank = 1), 0)::int AS "vulnerableSeverity"
  FROM grouped g
  GROUP BY g."projectId"
  HAVING COUNT(*) FILTER (WHERE g.rank < 2) > 0`;

/**
 * The counts of `countTeamFindingsByProject`, summed: how many VERSIONS of the team's live projects need action —
 * malicious not acknowledged (open or resolved), and open vulnerable. A version whose advisories are all withdrawn is
 * not counted (nothing to do). Narrowed to one project when `projectId` is given. The caller checks the membership.
 */
export async function countTeamFindings(
  db: Db,
  teamId: string,
  projectId?: string
): Promise<{ malicious: number; vulnerable: number }> {
  return sumCounts(await countTeamFindingsByProject(db, teamId, projectId));
}

const sumCounts = (byProject: readonly ProjectFindingCounts[]) =>
  byProject.reduce(
    (sum, p) => ({
      malicious: sum.malicious + p.malicious,
      vulnerable: sum.vulnerable + p.vulnerable,
    }),
    { malicious: 0, vulnerable: 0 }
  );

/**
 * The counts of `countTeamFindings` per project (one query). Projects with nothing that needs action are not listed.
 * Sorted by project id (byte order), so the same data gives the same answer. The caller checks the membership.
 */
export async function countTeamFindingsByProject(
  db: Db,
  teamId: string,
  projectId?: string
): Promise<ProjectFindingCounts[]> {
  const rows = await db.$queryRaw<
    Array<{
      projectId: string;
      malicious: number;
      vulnerable: number;
      vulnerableSeverity: number;
    }>
  >(Prisma.sql`
    ${groupedSql(teamId, projectId, false)}
    ${countsSql}
    ORDER BY "projectId" COLLATE "C"`);
  return rows.map(r => projectCounts(r));
}

/** One row of `countsSql`: `vulnerableSeverity` only when a severity is known (1 to 4). */
const projectCounts = (r: {
  projectId: string;
  malicious: number;
  vulnerable: number;
  vulnerableSeverity: number | null;
}): ProjectFindingCounts => {
  const top = r.vulnerableSeverity;
  return {
    projectId: r.projectId,
    malicious: r.malicious,
    vulnerable: r.vulnerable,
    ...(top === 1 || top === 2 || top === 3 || top === 4
      ? { vulnerableSeverity: top }
      : {}),
  };
};

interface PageGroup {
  headId: string;
  rank: number;
  sev: number;
  headOpenedAt: Date;
  advisoryCount: number;
  advisories: FindingAdvisoryRef[];
}

/**
 * One page of versions and the per-project counts, in ONE statement over the same `grouped` (the eligible rows are
 * read once, not once per question): the first `take` versions after the cursor, in the order of the list (rank, head
 * `openedAt` desc, head id), each with its advisories (those with the head's withdrawn state: head first, then
 * malicious, newest; at most `ADVISORY_LIST_LIMIT`). Rows of `kind` 'group' are the page, 'count' the counts.
 */
/** The severity key of a cursor; one made before the key existed starts its rank's keys over (4 in rank 1, else 0). */
const cursorSeverity = (c: FindingsCursor): number =>
  c.s ?? (c.r === 1 ? 4 : 0);

async function readPage(
  db: Db,
  teamId: string,
  projectId: string | undefined,
  cursor: FindingsCursor | undefined,
  take: number
): Promise<{ groups: PageGroup[]; byProject: ProjectFindingCounts[] }> {
  const openedAt = cursor ? new Date(cursor.o).toISOString() : '';
  const sev = cursor ? cursorSeverity(cursor) : 0;
  const after = cursor
    ? Prisma.sql`WHERE g.rank > ${cursor.r} OR (g.rank = ${cursor.r} AND (g.sev < ${sev}
        OR (g.sev = ${sev} AND (g."headOpenedAt" < ${openedAt}::timestamp
        OR (g."headOpenedAt" = ${openedAt}::timestamp AND g."headId" COLLATE "C" > ${cursor.i}::text COLLATE "C")))))`
    : Prisma.empty;
  const rows = await db.$queryRaw<
    Array<{
      kind: 'group' | 'count';
      ord: number;
      headId: string | null;
      rank: number | null;
      sev: number | null;
      headOpenedAt: Date | null;
      advisoryCount: number | null;
      advisories: RawAdvisoryRef[] | null;
      projectId: string | null;
      malicious: number | null;
      vulnerable: number | null;
      vulnerableSeverity: number | null;
    }>
  >(Prisma.sql`
    ${groupedSql(teamId, projectId, true)},
    page AS (
      SELECT g.*, (ROW_NUMBER() OVER (ORDER BY g.rank, g.sev DESC, g."headOpenedAt" DESC, g."headId" COLLATE "C"))::int AS ord
      FROM grouped g
      ${after}
      ORDER BY g.rank, g.sev DESC, g."headOpenedAt" DESC, g."headId" COLLATE "C"
      LIMIT ${take}
    ),
    advisories AS (
      SELECT pg."headId", jsonb_agg(jsonb_build_object('id', f."advisoryId",
        'summary', left(av.summary, ${ADVISORY_SUMMARY_MAX}::int), 'withdrawn', av.withdrawn IS NOT NULL,
        'isMalicious', f."isMalicious",
        'severity', CASE WHEN ${SEVERITY_PAIR_OK} THEN av.severity END,
        'severitySource', CASE WHEN ${SEVERITY_PAIR_OK} THEN av."severitySource" END,
        'cvss', CASE WHEN f."isMalicious" THEN NULL ELSE av.cvss END) ORDER BY u.ord) AS list
      FROM page pg
      CROSS JOIN LATERAL unnest(pg."advisoryIds") WITH ORDINALITY AS u(id, ord)
      JOIN project_findings f ON f.id = u.id
      JOIN osv_advisories av ON av.id = f."advisoryId"
      GROUP BY pg."headId"
    ),
    counts AS (${countsSql})
    SELECT 'group' AS kind, pg.ord, pg."headId", pg.rank::int AS rank, pg.sev::int AS sev, pg."headOpenedAt",
      pg."advisoryCount"::int AS "advisoryCount", a.list AS advisories,
      NULL::text AS "projectId", NULL::int AS malicious, NULL::int AS vulnerable, NULL::int AS "vulnerableSeverity"
    FROM page pg JOIN advisories a ON a."headId" = pg."headId"
    UNION ALL
    SELECT 'count', (ROW_NUMBER() OVER (ORDER BY c."projectId" COLLATE "C"))::int, NULL, NULL, NULL, NULL, NULL, NULL,
      c."projectId", c.malicious, c.vulnerable, c."vulnerableSeverity"
    FROM counts c
    ORDER BY kind, ord`);
  const groups: PageGroup[] = [];
  const byProject: ProjectFindingCounts[] = [];
  // One check per advisory of the page: the same advisory is listed under many versions and projects
  const memo = new Map<string, CheckedSeverity>();
  for (const r of rows) {
    if (r.kind === 'count') {
      byProject.push(
        projectCounts({
          projectId: r.projectId!,
          malicious: r.malicious!,
          vulnerable: r.vulnerable!,
          vulnerableSeverity: r.vulnerableSeverity,
        })
      );
    } else {
      groups.push({
        headId: r.headId!,
        rank: r.rank!,
        sev: r.sev!,
        headOpenedAt: r.headOpenedAt!,
        advisoryCount: r.advisoryCount!,
        advisories: r.advisories!.map(a => checkedAdvisory(a, memo)),
      });
    }
  }
  return { groups, byProject };
}

/** One package version of one component set. */
interface SetKey {
  setId: string;
  ecosystem: string;
  name: string;
  version: string;
}

/** How a package came into a set, by the position of its key. */
interface StoredRelation {
  i: number;
  direct: boolean;
  origins: string[];
  originState: number;
}

/**
 * Whether each of the packages is a direct one of its set and what it comes from, by position; one the set does not have is left out. Reads
 * one row of `set_components` per key: the first at or after it in the order of the primary key. With plain equalities
 * the planner may take the index on (ecosystem, name, version), which goes over the sets of every team. In this form
 * only a sort competes with the walk along the primary key, and with statistics that count the table as almost empty
 * (an ANALYZE right after a large delete) the two cost the same on paper while the sort reads every later row; so sorts
 * are off for this statement.
 */
export async function readDirect(
  db: Db,
  keys: readonly SetKey[]
): Promise<StoredRelation[]> {
  const read = (tx: Pick<Db, '$queryRaw'>) =>
    withPlannerOff(tx, ['enable_sort'], () =>
      tx.$queryRaw<StoredRelation[]>(Prisma.sql`
    SELECT w.i::int AS i, s.direct, s.origins, s."originState"
    FROM unnest(${keys.map(k => k.setId)}::text[], ${keys.map(k => k.ecosystem)}::text[],
      ${keys.map(k => k.name)}::text[], ${keys.map(k => k.version)}::text[])
      WITH ORDINALITY AS w(set_id, ecosystem, name, version, i)
    CROSS JOIN LATERAL (
      SELECT c."componentSetId", c.ecosystem, c.name, c.version, c.direct, c.origins, c."originState"
      FROM set_components c
      WHERE (c."componentSetId", c.ecosystem, c.name, c.version) >= (w.set_id, w.ecosystem, w.name, w.version)
      ORDER BY c."componentSetId", c.ecosystem, c.name, c.version
      LIMIT 1
    ) s
    WHERE s."componentSetId" = w.set_id AND s.ecosystem = w.ecosystem AND s.name = w.name AND s.version = w.version`)
    );
  // The setting lasts for a transaction: that of the caller, or (only a whole client can connect) one of its own
  // (it may wait for a connection as long as any other read of this page: the default is 2 seconds)
  return '$connect' in db
    ? db.$transaction(read, { maxWait: 10_000 })
    : read(db);
}

/**
 * How each finding's version came into its project, by finding id (ADR-0033 section 1), from the lockfiles the
 * dependency list shows. Read for the rows of one page only. A version that only another branch has, or that left the
 * lockfile, is not in the map.
 */
async function readRelations(
  db: Db,
  findings: {
    id: string;
    ecosystem: string;
    name: string;
    version: string;
    project: { id: string };
  }[],
  now: Date
): Promise<Map<string, FindingDependency>> {
  const shown = await shownHeads(
    db,
    [...new Set(findings.map(f => f.project.id))],
    now
  );
  const wanted = findings.flatMap(f =>
    (shown.get(f.project.id) ?? []).map(h => ({ f, h }))
  );
  if (wanted.length === 0) return new Map();
  const rows = await readDirect(
    db,
    wanted.map(({ f, h }) => ({
      setId: h.setId,
      ecosystem: f.ecosystem,
      name: f.name,
      version: f.version,
    }))
  );
  return new Map(
    rows.map(r => {
      const { f, h } = wanted[r.i - 1]!;
      return [
        f.id,
        { relation: relationOf(r.direct, h.directKnown), ...originsOfRow(r) },
      ];
    })
  );
}

/**
 * One page of the team's vulnerable versions. null: the caller is not an active member. 'project-not-found':
 * `projectId` is not a live project of the team. Paging is keyset (the sort key of the last item's head row): an item
 * whose sort key did not change between two pages is neither skipped nor repeated (one that moved forward, e.g.
 * reopened, shows up when the list is read again). `limit` counts versions.
 */
export async function listTeamFindings(
  db: Db,
  userId: string,
  teamId: string,
  query: FindingsQuery = {},
  now: Date = new Date()
): Promise<TeamFindingsResult | 'project-not-found' | null> {
  if (!(await activeRole(db, userId, teamId))) return null;
  const limit = query.limit ?? FINDING_LIMIT;
  if (query.projectId) {
    const project = await db.supplyChainProject.findFirst({
      where: { id: query.projectId, teamId, deletedAt: null },
      select: { id: true },
    });
    if (!project) return 'project-not-found';
  }
  const { groups, byProject } = await readPage(
    db,
    teamId,
    query.projectId,
    query.cursor,
    limit + 1
  );
  const page = groups.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    groups.length > limit && last
      ? encodeFindingsCursor({
          r: last.rank,
          s: last.sev,
          o: last.headOpenedAt.toISOString(),
          i: last.headId,
        })
      : null;
  const headIds = page.map(g => g.headId);
  const heads =
    headIds.length === 0
      ? []
      : await db.projectFinding.findMany({
          where: {
            id: { in: headIds },
            project: { teamId, deletedAt: null },
          },
          select: {
            id: true,
            ecosystem: true,
            name: true,
            version: true,
            isMalicious: true,
            openedAt: true,
            firstSeenAt: true,
            resolvedAt: true,
            acknowledgedAt: true,
            project: { select: { id: true, name: true, slug: true } },
          },
        });
  const byId = new Map(heads.map(h => [h.id, h]));
  const relations = await readRelations(db, heads, now);
  const findings: TeamFindingView[] = [];
  for (const g of page) {
    const r = byId.get(g.headId);
    if (!r) continue; // deleted (or the project was) between the two reads
    // The head advisory is the first of the list by construction (the same order as the head row): one source for its
    // id, summary (cut once, in SQL, by character) and withdrawn state
    const first = g.advisories[0]!;
    const head = {
      id: first.id,
      summary: first.summary,
      withdrawn: first.withdrawn,
    };
    findings.push({
      id: r.id,
      ecosystem: r.ecosystem,
      name: r.name,
      version: r.version,
      isMalicious: r.isMalicious,
      openedAt: r.openedAt,
      firstSeenAt: r.firstSeenAt,
      resolvedAt: r.resolvedAt,
      acknowledgedAt: r.acknowledgedAt,
      project: r.project,
      advisory: head,
      advisoryCount: g.advisoryCount,
      advisories: g.advisories,
      ...(relations.has(r.id) ? { dependency: relations.get(r.id)! } : {}),
    });
  }
  return {
    truncated: nextCursor !== null,
    nextCursor,
    limit,
    counts: sumCounts(byProject),
    byProject,
    findings,
  };
}

/**
 * Acknowledges the malicious rows of the finding's VERSION (projectId, ecosystem, name, version) that were resolved and
 * not acknowledged yet, in one UPDATE, as the caller (the version was removed and the secrets revoked; ADR-0023 §5),
 * and records one audit row for the request in the same transaction (the columns are only the current state; a reopen
 * clears them). The caller's team and the project being live are part of the same UPDATE and of the reads, so a
 * finding of another team's (or a deleted) project matches nothing: not-found. The project's finding lock is taken
 * once the version is known, like every other writer of these rows, so a reopen cannot interleave and leave only part
 * of the version acknowledged. Acknowledging again keeps the first acknowledgement. A finding that is not malicious is
 * not acknowledged by hand (it closes when the version changes): not-found. A version with a malicious, not withdrawn
 * row still in a lockfile: 'still-installed' (the route answers 409) and nothing is changed; vulnerable and withdrawn
 * rows do not hold it back.
 */
export async function acknowledgeFinding(
  db: Db,
  userId: string,
  teamId: string,
  findingId: string,
  audit: AuditContext,
  now: Date
): Promise<'ok' | 'not-found' | 'still-installed'> {
  if (!(await activeRole(db, userId, teamId))) return 'not-found';
  const live = { project: { teamId, deletedAt: null } };
  const target = await db.projectFinding.findFirst({
    where: { id: findingId, isMalicious: true, ...live },
    select: { projectId: true, ecosystem: true, name: true, version: true },
  });
  if (!target) return 'not-found';
  const { projectId, ecosystem, name, version } = target;
  await lockProject(db, projectId);
  // A malicious, not withdrawn row of the version still in a lockfile (rank 0): the acknowledgement would not cover
  // later installs
  const installed = Prisma.sql`EXISTS (
      SELECT 1 FROM project_findings g
      JOIN osv_advisories ga ON ga.id = g."advisoryId"
      WHERE g."projectId" = ${projectId} AND g.ecosystem = ${ecosystem} AND g.name = ${name} AND g.version = ${version}
        AND g."isMalicious" AND g."resolvedAt" IS NULL AND ga.withdrawn IS NULL)`;
  // One statement: a reopen racing with it matches 0 rows, and a row still installed blocks the whole version
  const updated = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE project_findings f
    SET "acknowledgedAt" = ${now.toISOString()}::timestamp, "acknowledgedById" = ${userId}
    WHERE f."projectId" = ${projectId} AND f.ecosystem = ${ecosystem} AND f.name = ${name} AND f.version = ${version}
      AND f."isMalicious" AND f."resolvedAt" IS NOT NULL AND f."acknowledgedAt" IS NULL
      AND EXISTS (SELECT 1 FROM supply_chain_projects p
        WHERE p.id = f."projectId" AND p."teamId" = ${teamId} AND p."deletedAt" IS NULL)
      AND NOT ${installed}
    RETURNING f.id`);
  if (updated.length === 0) {
    const [blocking] = await db.$queryRaw<Array<{ blocked: boolean }>>(
      Prisma.sql`SELECT ${installed} AS blocked`
    );
    if (blocking?.blocked) return 'still-installed';
    const row = await db.projectFinding.findFirst({
      where: { id: findingId, isMalicious: true, ...live },
      select: { acknowledgedAt: true },
    });
    if (!row) return 'not-found';
    return row.acknowledgedAt ? 'ok' : 'still-installed';
  }
  const findingIds = updated
    .map(r => r.id)
    .sort()
    .slice(0, AUDIT_FINDING_IDS_LIMIT);
  await recordAudit(
    db,
    audit,
    'supply_chain.finding.acknowledge',
    'project_finding',
    findingId,
    {
      teamId,
      findingId,
      projectId,
      ecosystem,
      name,
      version,
      count: updated.length,
      findingIds,
    }
  );
  return 'ok';
}

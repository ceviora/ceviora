/**
 * The history of a project's dependency responses (ADR-0023 section 5, "History"): the resolved findings, one item per
 * version and closing time.
 *
 * What is listed: the rows of `project_findings` with `resolvedAt IS NOT NULL`, and the closed periods that
 * `project_finding_periods` kept when a finding opened again (`recurred`). The unit is
 * (ecosystem, name, version, resolvedAt): the advisories that closed at the same time are one item, listed inside it
 * (the first `ADVISORY_LIST_LIMIT` and the count), whichever table each came from (the two are united before the fold,
 * so a group of which only a part recurred is still one item). A group in which any malicious row of
 * `project_findings` is not acknowledged is not listed: the inbox still shows it (`team-findings.ts`), so a resolved
 * finding is always in the inbox or here. The rule is for the current rows only: the inbox shows only the current state,
 * so a past period that nobody confirmed (a malicious version that came back unconfirmed) is listed, with `recurred`.
 * A period joins its finding on the id and the project id; a row where the two disagree is in no history.
 *
 * Who acknowledged is shown by name only, never by email or user id. The API says which kind of name it is and the
 * screen words it: `named` (with the name), `unnamed` (the user has no name), `deleted` (no user: the row lost its user
 * or the user was deleted). `former` is set when the person no longer is an active member of the team.
 *
 * The order is `resolvedAt` descending, then the smallest row id of the item (byte order; the id of a period row is the
 * id of that period, so two periods of one finding never share a key). The cursor holds that key,
 * so a page boundary inside a group of items closed at the same time neither repeats nor skips one. No total count.
 *
 * Authorization: any active member of the project's team (VIEWER too); anything else is null (the route answers 404).
 */
import { z } from 'zod';
import { Prisma } from '@/lib/generated/prisma/client';
import { authorizeProject, type Db } from './management';
import { ADVISORY_LIST_LIMIT, ADVISORY_SUMMARY_MAX } from './team-findings';

const HISTORY_PAGE_SIZE = 50;

const CursorSchema = z
  .object({
    // 1970..9999 (new Date(...).toISOString() throws outside it)
    t: z.iso
      .datetime()
      .refine(v => Date.parse(v) >= 0 && Date.parse(v) <= 253402300799999),
    i: z.uuid(),
  })
  .strict();
export type HistoryCursor = z.infer<typeof CursorSchema>;

const encodeHistoryCursor = (c: HistoryCursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

/** The cursor, or null when it is not one this module made (bad base64, JSON or shape). */
function decodeHistoryCursor(raw: string): HistoryCursor | null {
  if (raw.length > 256 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = CursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The query string: only an opaque `cursor`. A bad value is 400. */
export const HistoryQuerySchema = z.object({
  cursor: z
    .string()
    .transform((raw, ctx) => {
      const decoded = decodeHistoryCursor(raw);
      if (!decoded) ctx.addIssue({ code: 'custom', message: 'bad cursor' });
      return decoded as HistoryCursor;
    })
    .optional(),
});

export interface HistoryAdvisory {
  id: string;
  summary: string | null;
  withdrawn: boolean;
  isMalicious: boolean;
}

/** Who confirmed the response. Never an email or a user id. */
export type HistoryActor =
  | { kind: 'named'; name: string; former: boolean }
  | { kind: 'unnamed'; former: boolean }
  | { kind: 'deleted' };

export interface HistoryItem {
  /** The smallest row id of the item: the tie-break of the order and a stable key for the screen. */
  id: string;
  ecosystem: string;
  name: string;
  version: string;
  firstSeenAt: Date;
  openedAt: Date;
  resolvedAt: Date;
  isMalicious: boolean;
  /** A part of the item is a closed period of a finding that has opened again since (not the current state). */
  recurred: boolean;
  /** null: nobody confirmed (a vulnerable version that closed by itself, or a malicious one that came back unconfirmed). */
  acknowledgedAt: Date | null;
  acknowledgedBy: HistoryActor | null;
  /**
   * Set (only then) when the item was confirmed and the link to the person is gone: the retention of the audit log
   * removed it (acknowledger-retention.ts), or the user row was deleted. `acknowledgedBy` is then `deleted`; the screen
   * says that this history no longer records who confirmed it. A user who is only marked deleted (`deletedAt`) keeps the link, so
   * that is not this case.
   */
  acknowledgerUnlinked?: true;
  advisoryCount: number;
  advisories: HistoryAdvisory[];
}

export interface HistoryResult {
  items: HistoryItem[];
  nextCursor: string | null;
}

interface RawGroup {
  minId: string;
  ecosystem: string;
  name: string;
  version: string;
  firstSeenAt: Date;
  openedAt: Date;
  resolvedAt: Date;
  isMalicious: boolean;
  acknowledgedAt: Date | null;
  acknowledgedById: string | null;
  recurred: boolean;
  advisoryCount: number;
  advisories: HistoryAdvisory[];
}

/**
 * One page of groups in ONE statement: the project's resolved rows are folded by (ecosystem, name, version,
 * resolvedAt), the groups with an unacknowledged malicious row are dropped, the first `take` after the cursor are
 * kept, and only then the advisories of those groups are read (ordered and cut to `ADVISORY_LIST_LIMIT` there, so the
 * fold itself needs no ordered aggregate: that sort was most of the cost of a very large group of items). `resolvedAt <= cursor` narrows the rows before the
 * fold; the tie-break is applied after it (the smallest id is known only for the whole group). The key columns are
 * read as "C" (byte order), like the inbox, so equality and order are the same for every collation.
 */
async function readGroups(
  db: Db,
  projectId: string,
  cursor: HistoryCursor | undefined,
  take: number
): Promise<RawGroup[]> {
  const rowsAfter = cursor
    ? Prisma.sql`AND f."resolvedAt" <= ${cursor.t}::timestamp`
    : Prisma.empty;
  const groupsAfter = cursor
    ? Prisma.sql`AND (u."resolvedAt" < ${cursor.t}::timestamp
        OR MIN(u."rowId" COLLATE "C") COLLATE "C" > ${cursor.i}::text COLLATE "C")`
    : Prisma.empty;
  const periodsAfter = cursor
    ? Prisma.sql`AND pp."resolvedAt" <= ${cursor.t}::timestamp`
    : Prisma.empty;
  return db.$queryRaw<RawGroup[]>(Prisma.sql`
    WITH united AS (
      SELECT f.id AS "rowId", f.id AS "findingId", f.ecosystem, f.name, f.version, f."resolvedAt", f."firstSeenAt",
        f."openedAt", f."isMalicious", f."acknowledgedAt", f."acknowledgedById", false AS recurred
      FROM project_findings f
      WHERE f."projectId" = ${projectId} AND f."resolvedAt" IS NOT NULL ${rowsAfter}
      UNION ALL
      SELECT pp.id, f.id, f.ecosystem, f.name, f.version, pp."resolvedAt", f."firstSeenAt", pp."openedAt",
        pp."isMalicious", pp."acknowledgedAt", pp."acknowledgedById", true
      FROM project_finding_periods pp
      -- one look-up by primary key per period, and the project compared after it (LATERAL and OFFSET 0 leave the planner
      -- no other way): with statistics that count the tables as empty it paired every period with every finding
      CROSS JOIN LATERAL (
        SELECT x.* FROM project_findings x WHERE x.id = pp."findingId" OFFSET 0) f
      WHERE pp."projectId" = ${projectId} AND f."projectId" = pp."projectId" ${periodsAfter}
    ), grouped AS (
      SELECT MIN(u."rowId" COLLATE "C") COLLATE "C" AS "minId",
        u.ecosystem COLLATE "C" AS ecosystem, u.name COLLATE "C" AS name, u.version COLLATE "C" AS version,
        u."resolvedAt",
        MIN(u."firstSeenAt") AS "firstSeenAt", MIN(u."openedAt") AS "openedAt",
        BOOL_OR(u."isMalicious") AS "isMalicious",
        MAX(u."acknowledgedAt") AS "acknowledgedAt",
        BOOL_OR(u.recurred) AS recurred,
        COUNT(*)::int AS "advisoryCount",
        ARRAY_AGG(u."rowId") AS "rowIds",
        ARRAY_AGG(u."findingId") AS "findingIds"
      FROM united u
      GROUP BY u.ecosystem COLLATE "C", u.name COLLATE "C", u.version COLLATE "C", u."resolvedAt"
      HAVING NOT BOOL_OR(NOT u.recurred AND u."isMalicious" AND u."acknowledgedAt" IS NULL) ${groupsAfter}
      ORDER BY u."resolvedAt" DESC, MIN(u."rowId" COLLATE "C") COLLATE "C"
      LIMIT ${take}
    )
    SELECT g."minId", g.ecosystem, g.name, g.version, g."firstSeenAt", g."openedAt", g."resolvedAt", g."isMalicious",
      g."acknowledgedAt", g.recurred,
      -- who made the confirmation of that time: the rows of a group can have been confirmed on different days
      (SELECT x."acknowledgedById" FROM (
          SELECT r."acknowledgedAt", r."acknowledgedById"
          FROM project_findings r WHERE r.id = ANY(g."rowIds")
          UNION ALL
          SELECT pp."acknowledgedAt", pp."acknowledgedById"
          FROM project_finding_periods pp WHERE pp.id = ANY(g."rowIds")) x
        WHERE x."acknowledgedAt" = g."acknowledgedAt" ORDER BY x."acknowledgedById" LIMIT 1) AS "acknowledgedById",
      g."advisoryCount",
      (SELECT jsonb_agg(jsonb_build_object('id', x."advisoryId", 'summary', left(x.summary, ${ADVISORY_SUMMARY_MAX}::int),
          'withdrawn', x.withdrawn IS NOT NULL, 'isMalicious', x."isMalicious")
          ORDER BY x."isMalicious" DESC, x."advisoryId" COLLATE "C")
        FROM (
          SELECT r."advisoryId", r."isMalicious", av.summary, av.withdrawn
          FROM (SELECT DISTINCT unnest(g."findingIds") AS id) d
          -- by primary key, as for the periods above: joined freely it went through the findings of every project
          CROSS JOIN LATERAL (
            SELECT y."advisoryId", y."isMalicious" FROM project_findings y WHERE y.id = d.id OFFSET 0) r
          JOIN osv_advisories av ON av.id = r."advisoryId"
          ORDER BY r."isMalicious" DESC, r."advisoryId" COLLATE "C"
          LIMIT ${ADVISORY_LIST_LIMIT}::int
        ) x) AS advisories
    FROM grouped g
    ORDER BY g."resolvedAt" DESC, g."minId" COLLATE "C"`);
}

/** How each acknowledging user is shown: by name, or the kind of reason there is no name. */
async function readActors(
  db: Db,
  teamId: string,
  userIds: string[]
): Promise<Map<string, HistoryActor>> {
  const actors = new Map<string, HistoryActor>();
  if (userIds.length === 0) return actors;
  const [users, members] = await Promise.all([
    db.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, deletedAt: true },
    }),
    db.teamMember.findMany({
      where: { teamId, userId: { in: userIds }, leftAt: null },
      select: { userId: true },
    }),
  ]);
  const active = new Set(members.map(m => m.userId));
  for (const u of users) {
    if (u.deletedAt) continue; // shown as `deleted`: a deleted user's name is not shown
    const name = u.name?.trim() ?? '';
    const former = !active.has(u.id);
    actors.set(
      u.id,
      name ? { kind: 'named', name, former } : { kind: 'unnamed', former }
    );
  }
  return actors;
}

/**
 * One page of the project's history. null: the project does not exist, is deleted, or the caller is not an active
 * member of its team.
 */
export async function listFindingHistory(
  db: Db,
  userId: string,
  projectId: string,
  cursor?: HistoryCursor
): Promise<HistoryResult | null> {
  const authorized = await authorizeProject(db, userId, projectId, false);
  if (!authorized) return null;
  const rows = await readGroups(db, projectId, cursor, HISTORY_PAGE_SIZE + 1);
  const page = rows.slice(0, HISTORY_PAGE_SIZE);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > HISTORY_PAGE_SIZE && last
      ? encodeHistoryCursor({
          t: last.resolvedAt.toISOString(),
          i: last.minId,
        })
      : null;
  const actors = await readActors(db, authorized.project.teamId, [
    ...new Set(
      page.flatMap(g => (g.acknowledgedById ? [g.acknowledgedById] : []))
    ),
  ]);
  return {
    nextCursor,
    items: page.map(g => ({
      id: g.minId,
      ecosystem: g.ecosystem,
      name: g.name,
      version: g.version,
      firstSeenAt: g.firstSeenAt,
      openedAt: g.openedAt,
      resolvedAt: g.resolvedAt,
      isMalicious: g.isMalicious,
      recurred: g.recurred,
      acknowledgedAt: g.acknowledgedAt,
      acknowledgedBy: g.acknowledgedAt
        ? ((g.acknowledgedById
            ? actors.get(g.acknowledgedById)
            : undefined) ?? {
            kind: 'deleted',
          })
        : null,
      ...(g.acknowledgedAt && !g.acknowledgedById
        ? { acknowledgerUnlinked: true as const }
        : {}),
      advisoryCount: g.advisoryCount,
      advisories: g.advisories ?? [],
    })),
  };
}

/**
 * The dependencies of a project that are checked (ADR-0023 section 5, "Checked dependencies"): the packages of the
 * lockfile that was read last. They are rows the matching itself reads, so the list never has a package that is not
 * matched: a private, git or path dependency is not sent and is not in it. The re-match reads every head in its window;
 * the list has one per ecosystem (below), so a version that only another branch has is in the findings, not here.
 *
 * A project has one head per ref, and may have a ref per ecosystem (ADR-0032 section 4). One head per ecosystem is
 * shown: the newest one that is not of a pull request (of a pull request only when there is no other). A head that left
 * the re-match window is left out while another one is inside it, and shown when it is all there is: the coverage of the
 * project then says that it is no longer checked.
 *
 * The cursor carries the sets that the first page listed, so a sync between two pages does not mix two lockfiles. They
 * are read only when they belong to the project.
 *
 * The list can be narrowed to the direct, the transitive or the "not known" packages. The cursor carries that too, so a
 * list is of one kind from its first page to its last.
 *
 * Authorization: any active member of the project's team (VIEWER too); anything else is null (the route answers 404).
 */
import { z } from 'zod';
import type { SetComponent } from '@/lib/generated/prisma/client';
import {
  relationOf,
  shownHeads,
  type DependencyRelation,
} from './dependency-heads';
import { authorizeProject, type Db } from './management';
import { originsOfRow, type PackageOrigins } from './origins';

/** The first page is short (the section is open on the project screen); the next ones are asked for. */
const DEPENDENCY_FIRST_PAGE = 50;
const DEPENDENCY_NEXT_PAGE = 200;
/** One set per ecosystem: a cursor with more is not ours. */
const MAX_SETS = 8;

const RelationSchema = z.enum(['direct', 'transitive', 'unknown']);

const CursorSchema = z
  .object({
    /** The sets that are left, the first one being read. */
    s: z.array(z.uuid()).min(1).max(MAX_SETS),
    /** The last row given of the first set; absent at its start. */
    a: z
      .tuple([z.string().max(64), z.string().max(512), z.string().max(256)])
      .optional(),
    /** Only the packages of this relation. */
    r: RelationSchema.optional(),
  })
  .strict();
type DependencyCursor = z.infer<typeof CursorSchema>;

const encodeCursor = (c: DependencyCursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

/** The query string: `relation` for the first page, an opaque `cursor` for the next ones. A bad value is 400. */
export const DependencyQuerySchema = z.object({
  relation: RelationSchema.optional(),
  cursor: z
    .string()
    .max(8192)
    .regex(/^[A-Za-z0-9_-]+$/)
    .transform((raw, ctx) => {
      try {
        const parsed = CursorSchema.safeParse(
          JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
        );
        // (PostgreSQL has no NUL in a text)
        if (
          parsed.success &&
          !parsed.data.a?.some((v: string) => v.includes('\0'))
        )
          return parsed.data;
      } catch {
        // falls through: not JSON
      }
      ctx.addIssue({ code: 'custom', message: 'bad cursor' });
      return z.NEVER;
    })
    .optional(),
});

/** A lockfile the list comes from. */
export interface DependencySource {
  lockfileKind: string;
  ref: string;
  componentCount: number;
  lastSeenAt: Date;
  /** False: this lockfile does not say which packages are direct. */
  directKnown: boolean;
}

export interface DependencyItem {
  ecosystem: string;
  name: string;
  version: string;
  /** What the open findings of the project say about this version; null: no known problem was found. */
  finding: 'malicious' | 'vulnerable' | null;
  relation: DependencyRelation;
  /** Where a package that is not direct comes from; absent when it is not recorded. */
  via?: PackageOrigins;
}

export interface DependencyPage {
  sources: DependencySource[];
  /** All the packages of `sources`. */
  total: number;
  /** How many of them are of each relation, on the first page of a project whose lockfile was read. */
  relations?: Record<DependencyRelation, number>;
  items: DependencyItem[];
  nextCursor: string | null;
}

/** The sets that say which packages are direct: known from the heads, and read for a set of an older cursor. */
async function directKnownOf(
  db: Db,
  heads: { setId: string; directKnown: boolean }[],
  sets: string[]
): Promise<Set<string>> {
  const known = new Map(heads.map(h => [h.setId, h.directKnown]));
  for (const id of sets)
    if (!known.has(id))
      known.set(
        id,
        (await db.setComponent.findFirst({
          where: { componentSetId: id, direct: true },
          select: { name: true },
        })) !== null
      );
  return new Set([...known].filter(([, k]) => k).map(([id]) => id));
}

/** How many packages of the heads are of each relation. Only the direct ones are counted; the rest follows. */
async function countRelations(
  db: Db,
  heads: { setId: string; directKnown: boolean; componentCount: number }[]
): Promise<Record<DependencyRelation, number>> {
  const direct = new Map(
    (
      await db.setComponent.groupBy({
        by: ['componentSetId'],
        where: {
          componentSetId: {
            in: heads.filter(h => h.directKnown).map(h => h.setId),
          },
          direct: true,
        },
        _count: { _all: true },
      })
    ).map(g => [g.componentSetId, g._count._all])
  );
  const counts = { direct: 0, transitive: 0, unknown: 0 };
  for (const h of heads) {
    const own = direct.get(h.setId) ?? 0;
    counts.direct += own;
    counts[h.directKnown ? 'transitive' : 'unknown'] += h.componentCount - own;
  }
  return counts;
}

type Row = Pick<
  SetComponent,
  'ecosystem' | 'name' | 'version' | 'direct' | 'origins' | 'originState'
>;
type Key = [ecosystem: string, name: string, version: string];

/**
 * The next direct packages of a set. Apart from the read of the others, with the OFFSET 0: a set may have few direct ones
 * or none left, and for an ORDER BY with a LIMIT the planner then walks the index over (ecosystem, name, version) through
 * the rows of every project. So they are all read by the partial index first, and sorted.
 */
const readDirect = (
  db: Db,
  setId: string,
  after: Key | undefined,
  take: number
): Promise<Row[]> => db.$queryRaw`
  SELECT * FROM (
    SELECT ecosystem, name, version, direct, origins, "originState" FROM set_components
    WHERE "componentSetId" = ${setId} AND direct OFFSET 0) d
  WHERE ${after === undefined} OR (ecosystem, name, version)
    > (${after?.[0] ?? ''}, ${after?.[1] ?? ''}, ${after?.[2] ?? ''})
  ORDER BY ecosystem, name, version
  LIMIT ${take}`;

/** The next packages of a set, or those that are not direct. */
const readRows = (
  db: Db,
  setId: string,
  onlyIndirect: boolean,
  after: Key | undefined,
  take: number
): Promise<Row[]> =>
  db.setComponent.findMany({
    where: {
      componentSetId: setId,
      ...(onlyIndirect ? { direct: false } : {}),
      ...(after
        ? {
            OR: [
              { ecosystem: { gt: after[0] } },
              { ecosystem: after[0], name: { gt: after[1] } },
              {
                ecosystem: after[0],
                name: after[1],
                version: { gt: after[2] },
              },
            ],
          }
        : {}),
    },
    select: {
      ecosystem: true,
      name: true,
      version: true,
      direct: true,
      origins: true,
      originState: true,
    },
    orderBy: [{ ecosystem: 'asc' }, { name: 'asc' }, { version: 'asc' }],
    take,
  });

/** One page of the packages. null: no such project for this caller. */
export async function listProjectDependencies(
  db: Db,
  userId: string,
  projectId: string,
  cursor?: DependencyCursor,
  now: Date = new Date(),
  relation: DependencyRelation | undefined = cursor?.r
): Promise<DependencyPage | null> {
  if (!(await authorizeProject(db, userId, projectId, false))) return null;
  const heads = (await shownHeads(db, [projectId], now)).get(projectId) ?? [];
  let sets = heads.map(h => h.setId);
  if (cursor) {
    const own = await db.componentSet.findMany({
      where: { id: { in: cursor.s }, projectId },
      select: { id: true },
    });
    const known = new Set(own.map(s => s.id));
    sets = cursor.s.filter(id => known.has(id));
    // The set being read is gone: the row to go on from means nothing in the next one
    if (sets[0] !== cursor.s[0]) cursor = { s: cursor.s, r: cursor.r };
  }
  const size = cursor ? DEPENDENCY_NEXT_PAGE : DEPENDENCY_FIRST_PAGE;
  let after = cursor?.a as Key | undefined;
  const rows: {
    ecosystem: string;
    name: string;
    version: string;
    relation: DependencyRelation;
    via?: PackageOrigins;
  }[] = [];
  const knownOf = await directKnownOf(db, heads, sets);
  let nextCursor: string | null = null;
  // A set that knows its direct packages has none of an unknown relation, and one that does not has only those
  if (relation === 'unknown') sets = sets.filter(id => !knownOf.has(id));
  else if (relation) sets = sets.filter(id => knownOf.has(id));
  while (sets.length > 0) {
    const want = size - rows.length;
    const read =
      relation === 'direct'
        ? await readDirect(db, sets[0]!, after, want + 1)
        : await readRows(db, sets[0]!, relation !== undefined, after, want + 1);
    const directKnown = knownOf.has(sets[0]!);
    rows.push(
      ...read.slice(0, want).map(r => ({
        ecosystem: r.ecosystem,
        name: r.name,
        version: r.version,
        relation: relationOf(r.direct, directKnown),
        ...originsOfRow(r),
      }))
    );
    if (read.length > want) {
      const last = rows[rows.length - 1];
      nextCursor = encodeCursor({
        s: sets,
        ...(relation ? { r: relation } : {}),
        // (no row when the page was full before this set: it starts at its beginning)
        ...(want > 0 && last
          ? {
              a: [last.ecosystem, last.name, last.version] as const satisfies [
                string,
                string,
                string,
              ],
            }
          : {}),
      });
      break;
    }
    sets = sets.slice(1);
    after = undefined;
  }
  const open =
    rows.length === 0
      ? []
      : await db.projectFinding.findMany({
          where: {
            projectId,
            resolvedAt: null,
            // a withdrawn advisory says nothing any more, as in the counts of the findings
            advisory: { withdrawn: null },
            name: { in: [...new Set(rows.map(r => r.name))] },
          },
          select: {
            ecosystem: true,
            name: true,
            version: true,
            isMalicious: true,
          },
        });
  const key = (r: { ecosystem: string; name: string; version: string }) =>
    JSON.stringify([r.ecosystem, r.name, r.version]);
  const found = new Map<string, 'malicious' | 'vulnerable'>();
  for (const f of open)
    if (found.get(key(f)) !== 'malicious')
      found.set(key(f), f.isMalicious ? 'malicious' : 'vulnerable');
  return {
    sources: heads.map(h => ({
      lockfileKind: h.lockfileKind,
      ref: h.ref,
      componentCount: h.componentCount,
      lastSeenAt: h.lastSeenAt,
      directKnown: h.directKnown,
    })),
    total: heads.reduce((sum, h) => sum + h.componentCount, 0),
    ...(cursor || heads.length === 0
      ? {}
      : { relations: await countRelations(db, heads) }),
    items: rows.map(r => ({ ...r, finding: found.get(key(r)) ?? null })),
    nextCursor,
  };
}

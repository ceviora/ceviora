/**
 * Which lockfiles of a project its dependency list shows, and how many packages they have (project-dependencies.ts).
 * Authorization is the caller's.
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import { lockfileEcosystem } from './ecosystems';
import { REMATCH_HEAD_WINDOW_MS } from './rematch-window';
import { PR_REF_SQL_PATTERN, PR_REF_SQL_PREFIX } from './retention';

interface HeadRow {
  projectId: string;
  ref: string;
  pullRequest: boolean;
  lastSeenAt: Date;
  lockfileKind: string;
  setId: string;
  componentCount: number;
  /** The set says which of its packages are direct (ADR-0033 section 1); without it none is called transitive. */
  directKnown: boolean;
}

/** How a package came into the project (ADR-0033 section 1). */
export type DependencyRelation = 'direct' | 'transitive' | 'unknown';

/** The one rule: a set that has no direct row does not know, whatever lockfile or CLI it came from. */
export const relationOf = (
  direct: boolean,
  directKnown: boolean
): DependencyRelation =>
  direct ? 'direct' : directKnown ? 'transitive' : 'unknown';

/** The heads that are shown for each project (see project-dependencies.ts), in the order of their ecosystem. */
export async function shownHeads(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  projectIds: string[],
  now: Date
): Promise<Map<string, HeadRow[]>> {
  if (projectIds.length === 0) return new Map();
  const since = new Date(now.getTime() - REMATCH_HEAD_WINDOW_MS);
  // One row per lockfile kind here, one per ecosystem below: the kinds of an ecosystem are known to the code only
  const rows = await db.$queryRaw<HeadRow[]>`
    SELECT x.*, c."componentCount",
      EXISTS (SELECT 1 FROM set_components s WHERE s."componentSetId" = x."setId" AND s.direct) AS "directKnown"
    FROM (
      -- picked before the sets are joined: a project can have a head for each of many pull requests
      SELECT DISTINCT ON (y."projectId", y."lockfileKind") y.*
      FROM (
        SELECT h."projectId", h.ref, h."lastSeenAt", n."lockfileKind", n."componentSetId" AS "setId",
          (starts_with(h.ref, ${PR_REF_SQL_PREFIX}) OR h.ref ~ ${PR_REF_SQL_PATTERN}) AS "pullRequest"
        FROM project_ref_heads h JOIN dependency_snapshots n ON n.id = h."snapshotId"
        WHERE h."projectId" = ANY(${projectIds})
      ) y
      ORDER BY y."projectId", y."lockfileKind", y."lastSeenAt" < ${since}, y."pullRequest", y."lastSeenAt" DESC, y.ref
    ) x JOIN component_sets c ON c.id = x."setId"
    ORDER BY x."projectId", x."lockfileKind"`;
  const byProject = new Map<string, HeadRow[]>();
  for (const row of rows)
    byProject.set(row.projectId, [
      ...(byProject.get(row.projectId) ?? []),
      row,
    ]);
  for (const [id, heads] of byProject) {
    const inWindow = heads.filter(h => h.lastSeenAt >= since);
    const best = new Map<string, HeadRow>();
    const order = (a: HeadRow, b: HeadRow) =>
      Number(a.pullRequest) - Number(b.pullRequest) ||
      b.lastSeenAt.getTime() - a.lastSeenAt.getTime() ||
      (a.lockfileKind < b.lockfileKind ? -1 : 1);
    const all = [...heads].sort(order);
    // Nothing is in the window: only what was read last
    for (const h of inWindow.length > 0
      ? [...inWindow].sort(order)
      : all.slice(0, 1)) {
      const key = lockfileEcosystem(h.lockfileKind) ?? h.lockfileKind;
      if (!best.has(key)) best.set(key, h);
    }
    byProject.set(
      id,
      [...best.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, h]) => h)
    );
  }
  return byProject;
}

/** How many packages are checked for each project. A project that never had a lockfile read is not in the map. */
export async function countProjectDependencies(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  projectIds: string[],
  now: Date = new Date()
): Promise<Map<string, number>> {
  const heads = await shownHeads(db, projectIds, now);
  return new Map(
    [...heads].map(([id, list]) => [
      id,
      list.reduce((sum, h) => sum + h.componentCount, 0),
    ])
  );
}

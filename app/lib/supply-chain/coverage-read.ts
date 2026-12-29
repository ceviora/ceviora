/** Reads the coverage of projects (coverage.ts) for the management API. Authorization is the caller's. */
import { Prisma } from '@/lib/generated/prisma/client';
import {
  isCompleteWorkflowScan,
  REMOVED_RETENTION_MS,
  SYNC_STATUS,
} from '@/app/lib/github-app/sync-status';
import { workflowScanEnabled } from '@/app/lib/github/config';
import {
  readLockfileDetail,
  type LockfileDetailRow,
} from '@/app/lib/github/lockfile-detail';
import { coverageOf, type ProjectCoverage, type StoppedSync } from './coverage';
import { lockfileEcosystem } from './ecosystems';
import { staleAfterMs } from './osv-status';
import { latestSuccessByEcosystem } from './osv-sync';
import { rematchEnabled } from './rematch';
import { REMATCH_HEAD_WINDOW_MS } from './rematch-window';
import { PR_REF_SQL_PATTERN, PR_REF_SQL_PREFIX } from './retention';

type Db = Pick<
  Prisma.TransactionClient,
  'githubRepository' | 'osvSyncRun' | '$queryRaw'
>;

/**
 * Why the sync of a repository stopped, and from when its project is deleted: the conditions and the retention of
 * `purgeRemovedInstallations` and `purgeDroppedRepositories` (maintenance.ts). What deletes comes first: a repository
 * that left the selection goes also while its App is suspended. A suspended App and a switch turned off in Ceviora
 * delete nothing by themselves.
 */
function stoppedOf(r: {
  enabled: boolean;
  syncStatus: string;
  updatedAt: Date;
  installation: { removedAt: Date | null; suspendedAt: Date | null };
}): StoppedSync | undefined {
  const after = (since: Date) =>
    new Date(since.getTime() + REMOVED_RETENTION_MS).toISOString();
  const { removedAt, suspendedAt } = r.installation;
  if (removedAt) return { reason: 'removed', deletesAfter: after(removedAt) };
  // (`updatedAt` is what the purge reads)
  if (!r.enabled && r.syncStatus === SYNC_STATUS.notFound)
    return { reason: 'dropped', deletesAfter: after(r.updatedAt) };
  if (suspendedAt) return { reason: 'suspended', deletesAfter: null };
  return r.enabled ? undefined : { reason: 'off', deletesAfter: null };
}

/** The last sync left something unchecked. A row that cannot say (written before the columns) counts: the next sync writes them. */
function isPartial(row: LockfileDetailRow): boolean {
  const { checkedLockfile, unchecked, reasons } = readLockfileDetail(row);
  return (
    checkedLockfile.kind !== 'known' ||
    unchecked.names.length > 0 ||
    unchecked.unknownCount > 0 ||
    reasons.length > 0
  );
}

/**
 * When the dependencies of each project were last seen: the newest head that is not of a pull request, and only for a
 * project with nothing else the newest one (the order in which the retention keeps heads). A recent pull request must
 * not hide a main branch that has left the re-match window. A branch that left it beside a newer one counts as no
 * longer used, as it does for the re-match and the retention.
 */
async function lastSeen(
  db: Db,
  projectIds: string[]
): Promise<Map<string, Date>> {
  const pr = Prisma.sql`(starts_with(ref, ${PR_REF_SQL_PREFIX}) OR ref ~ ${PR_REF_SQL_PATTERN})`;
  const rows = await db.$queryRaw<Array<{ projectId: string; at: Date }>>`
    SELECT "projectId", COALESCE(MAX("lastSeenAt") FILTER (WHERE NOT ${pr}), MAX("lastSeenAt")) AS at
    FROM project_ref_heads
    WHERE "projectId" = ANY(${projectIds})
    GROUP BY "projectId"`;
  return new Map(rows.map(r => [r.projectId, r.at]));
}

/**
 * Every kind of lockfile among the heads of each project that are still re-matched. One ref has one ecosystem, but a
 * project may have a ref per ecosystem (ADR-0032 section 4), so one head does not speak for the others.
 */
async function lockfileKinds(
  db: Db,
  projectIds: string[],
  since: Date
): Promise<Map<string, string[]>> {
  const rows = await db.$queryRaw<
    Array<{ projectId: string; lockfileKind: string }>
  >`
    SELECT DISTINCT h."projectId", n."lockfileKind"
    FROM project_ref_heads h JOIN dependency_snapshots n ON n.id = h."snapshotId"
    WHERE h."projectId" = ANY(${projectIds}) AND h."lastSeenAt" >= ${since}`;
  const kinds = new Map<string, string[]>();
  for (const r of rows)
    kinds.set(r.projectId, [...(kinds.get(r.projectId) ?? []), r.lockfileKind]);
  return kinds;
}

export async function readProjectCoverage(
  db: Db,
  projectIds: string[],
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env
): Promise<Map<string, ProjectCoverage>> {
  if (projectIds.length === 0) return new Map();
  const [repositories, seenAt, kindsOf, syncedAt] = await Promise.all([
    db.githubRepository.findMany({
      where: { projectId: { in: projectIds } },
      select: {
        projectId: true,
        enabled: true,
        updatedAt: true,
        syncStatus: true,
        checkedLockfile: true,
        uncheckedLockfiles: true,
        syncDetails: true,
        workflowScanStatus: true,
        installation: {
          select: {
            removedAt: true,
            suspendedAt: true,
            workflowScanEnabledAt: true,
          },
        },
      },
    }),
    lastSeen(db, projectIds),
    lockfileKinds(
      db,
      projectIds,
      new Date(now.getTime() - REMATCH_HEAD_WINDOW_MS)
    ),
    latestSuccessByEcosystem(db),
  ]);
  const repoOf = new Map(repositories.map(r => [r.projectId, r]));
  const rematchOn = rematchEnabled(env);
  const oldestSync = now.getTime() - staleAfterMs();
  // An ecosystem this code does not know, or one that never synced, is not fresh
  const fresh = (kind: string) => {
    const ecosystem = lockfileEcosystem(kind);
    const at = ecosystem && syncedAt.get(ecosystem);
    return at !== undefined && at.getTime() >= oldestSync;
  };
  const workflowOn = workflowScanEnabled(env);
  const allFresh = (kinds: string[]) => kinds.length > 0 && kinds.every(fresh);
  return new Map(
    projectIds.map(id => {
      const r = repoOf.get(id);
      return [
        id,
        coverageOf(
          {
            repository: r
              ? {
                  enabled: r.enabled,
                  syncStatus: r.syncStatus,
                  installationActive:
                    r.installation.removedAt === null &&
                    r.installation.suspendedAt === null,
                  partial: isPartial(r),
                  stopped: stoppedOf(r),
                  workflowChecked:
                    workflowOn &&
                    r.installation.workflowScanEnabledAt !== null &&
                    isCompleteWorkflowScan(r.workflowScanStatus),
                }
              : null,
            checkedAt: seenAt.get(id) ?? null,
            rematchOn,
            advisoriesFresh: allFresh(kindsOf.get(id) ?? []),
          },
          now,
          REMATCH_HEAD_WINDOW_MS
        ),
      ];
    })
  );
}

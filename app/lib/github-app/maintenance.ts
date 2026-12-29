/**
 * The daily jobs that need no GitHub call (ADR-0026 sections 3 and 4): marking every active repository for the
 * reconcile, deleting the expired install states, and deleting what an uninstall (or a repository taken out of the
 * selection) left after 30 days.
 */
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { idString } from './deps';
import {
  LISTABLE_INSTALLATION,
  SYNCABLE_INSTALLATION,
  SYNCABLE_REPOSITORY,
} from './eligibility';
import { errorKind } from './error-kind';
import { REMOVED_RETENTION_MS, SYNC_STATUS } from './sync-status';
import {
  PURGE_BUDGET_MS,
  purgeDeletedProjectFindings,
} from '@/app/lib/supply-chain/deleted-projects';

export { REMOVED_RETENTION_MS, PURGE_BUDGET_MS, purgeDeletedProjectFindings };
const PURGE_BATCH = 20;

/**
 * Marks every enabled repository of an active installation (and the installation's repository list) so that the
 * one-minute pickup reconciles its default branch's head, spread over the minutes instead of in one burst. A mark that
 * is already set is left as it is.
 */
export async function markDailyReconcile(db: PrismaClient, now: Date) {
  const repositories = await db.githubRepository.updateMany({
    where: { ...SYNCABLE_REPOSITORY, syncRequestedAt: null },
    data: { syncRequestedAt: now },
  });
  const installations = await db.githubInstallation.updateMany({
    where: { ...SYNCABLE_INSTALLATION, repositoriesSyncRequestedAt: null },
    data: { repositoriesSyncRequestedAt: now },
  });
  return {
    repositories: repositories.count,
    installations: installations.count,
  };
}

/**
 * A deleted team (`teams.deletedAt`) starts the same 30 days as an uninstall (ADR-0026 section 4): its active
 * installations get `removedAt` = the team's `deletedAt` (so the days count from the deletion, not from this run), and
 * their repositories are disabled with their projects kept. The purge below then deletes them when the time is up; one
 * that is already past it goes in the same run. GitHub is not asked: the team is gone, the installation on GitHub's side
 * is for the team's owner to remove (the delete screen says so).
 */
export async function removeInstallationsOfDeletedTeams(db: PrismaClient) {
  const removed = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE github_installations i SET "removedAt" = t."deletedAt"
    FROM teams t
    WHERE t.id = i."teamId" AND t."deletedAt" IS NOT NULL AND i."removedAt" IS NULL
    RETURNING i.id`;
  if (removed.length > 0)
    await db.githubRepository.updateMany({
      where: { installationId: { in: removed.map(r => r.id) } },
      data: { enabled: false },
    });
  return removed.length;
}

/** Install states past their expiry (used or not). */
export async function deleteExpiredInstallStates(db: PrismaClient, now: Date) {
  const { count } = await db.githubInstallState.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  return count;
}

/**
 * Deletes projects (snapshots, sets, heads and findings cascade) and what refers to them without a foreign key: the
 * in-app notifications that name the project (`metadata.projectId`; the notifications of the vendor feature carry
 * vendor, notice, team and incident ids and no project id). Only a project of `teamId` is deleted, so a mismatched row
 * can never delete another team's project. Returns how many projects went.
 */
async function deleteProjects(
  tx: Prisma.TransactionClient,
  teamId: string,
  projectIds: string[]
): Promise<number> {
  if (projectIds.length === 0) return 0;
  const owned = await tx.supplyChainProject.findMany({
    where: { id: { in: projectIds }, teamId },
    select: { id: true },
  });
  const ids = owned.map(p => p.id);
  if (ids.length === 0) return 0;
  await tx.$executeRaw`DELETE FROM user_notifications WHERE metadata->>'projectId' = ANY(${ids}::text[])`;
  const deleted = await tx.supplyChainProject.deleteMany({
    where: { id: { in: ids } },
  });
  return deleted.count;
}

/**
 * Installations removed more than 30 days ago are deleted with their repository rows, and so are the projects made
 * from them: a repository name and internal package names do not stay. A project taken over by a reinstall is no longer
 * referenced by the old rows and stays. Due installations are taken until none is left or the time budget is spent; one
 * that fails is logged and skipped (the next day tries again).
 */
export async function purgeRemovedInstallations(
  db: PrismaClient,
  now: () => Date,
  budgetMs = PURGE_BUDGET_MS
) {
  const startedAt = Date.now();
  const cutoff = () => new Date(now().getTime() - REMOVED_RETENTION_MS);
  let installations = 0;
  let projects = 0;
  let failed = 0;
  const skip = new Set<string>();
  while (Date.now() - startedAt < budgetMs) {
    const due = await db.githubInstallation.findMany({
      where: {
        removedAt: { not: null, lt: cutoff() },
        id: { notIn: [...skip] },
      },
      select: { id: true, githubInstallationId: true, teamId: true },
      take: PURGE_BATCH,
    });
    if (due.length === 0) break;
    for (const installation of due) {
      try {
        const purged = await db.$transaction(
          async tx => {
            // Read the row again under a lock: a reconnect after the pick (removedAt back to null) must not lose its
            // installation and projects. A bind that arrives while this runs finds the row gone and fails (the user
            // connects again; nothing of the new connection is lost)
            const still = await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM github_installations
              WHERE id = ${installation.id} AND "removedAt" IS NOT NULL AND "removedAt" < ${cutoff()}
              FOR UPDATE`;
            if (still.length === 0) return false;
            // The projects before the repository rows: a project's deletion locks the project (FOR UPDATE) and then
            // switches its repository off, so locking the repository rows first could deadlock with it (lock order:
            // installation, project, repository, as the sync's result). FOR NO KEY UPDATE, not FOR UPDATE: it still
            // waits for a deletion, but not for the foreign key check (FOR KEY SHARE) of a reinstall that takes the
            // project over while holding the old repository row, which would deadlock with the row lock below
            await tx.$queryRaw`
              SELECT p.id FROM supply_chain_projects p
              JOIN github_repositories r ON r."projectId" = p.id
              WHERE r."installationId" = ${installation.id}
              FOR NO KEY UPDATE OF p`;
            // The repository rows under a lock too: a reinstall that takes a project over (the old row's projectId
            // to null, a new row pointing at it) is waited for, and its project is then not ours to delete
            const rows = await tx.$queryRaw<{ projectId: string }[]>`
              SELECT "projectId" FROM github_repositories
              WHERE "installationId" = ${installation.id} AND "projectId" IS NOT NULL
              FOR UPDATE`;
            projects += await deleteProjects(
              tx,
              installation.teamId,
              rows.map(r => r.projectId)
            );
            await tx.githubInstallation.delete({
              where: { id: installation.id },
            });
            return true;
          },
          { timeout: 300_000 }
        );
        if (!purged) {
          skip.add(installation.id);
          continue;
        }
        installations++;
        logger.info('GitHub App installation purged', {
          metadata: {
            installationId: idString(installation.githubInstallationId),
          },
        });
      } catch (error) {
        failed++;
        skip.add(installation.id);
        logger.error('GitHub App installation purge failed', {
          metadata: {
            installationId: idString(installation.githubInstallationId),
            kind: errorKind(error),
          },
        });
      }
    }
  }
  return { installations, projects, failed };
}

/**
 * A repository that left the installation's selection is disabled with `not-found` (installation-sync); after 30 days
 * (its `updatedAt`, which nothing writes to a disabled row: there is no column for the time it was taken out) the row
 * and its project are deleted, as for an uninstall. Only rows of an installation that is still active: a removed
 * installation is purged as a whole.
 *
 * The rows are picked outside a transaction; each one is read again under its locks before anything goes (tracked
 * CRO-5 of ADR-0028 stage 2): a repository the selection took back meanwhile (the list's transaction re-enables it
 * while holding the installation's row) is not deleted with its project. Lock order: installation (FOR SHARE, which
 * waits for the list's FOR NO KEY UPDATE), project (FOR NO KEY UPDATE, which waits for a deletion), repository.
 */
export async function purgeDroppedRepositories(
  db: PrismaClient,
  now: () => Date
) {
  const cutoff = new Date(now().getTime() - REMOVED_RETENTION_MS);
  const due = await db.githubRepository.findMany({
    where: {
      enabled: false,
      syncStatus: SYNC_STATUS.notFound,
      updatedAt: { lt: cutoff },
      installation: LISTABLE_INSTALLATION,
    },
    select: {
      id: true,
      projectId: true,
      installationId: true,
      installation: { select: { teamId: true } },
    },
    take: 200,
  });
  let repositories = 0;
  let projects = 0;
  let failed = 0;
  for (const row of due) {
    try {
      const purged = await db.$transaction(
        async tx => {
          await tx.$queryRaw`
          SELECT id FROM github_installations WHERE id = ${row.installationId} FOR SHARE`;
          if (row.projectId)
            await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${row.projectId} FOR NO KEY UPDATE`;
          // Still dropped, still old, still of the same project: otherwise the selection took it back (or it moved)
          const still = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM github_repositories
          WHERE id = ${row.id}
            AND NOT enabled
            AND "syncStatus" = ${SYNC_STATUS.notFound}
            AND "updatedAt" < ${cutoff.toISOString()}::timestamp
            AND "projectId" IS NOT DISTINCT FROM ${row.projectId}::text
          FOR UPDATE`;
          if (still.length === 0) return false;
          if (row.projectId)
            projects += await deleteProjects(tx, row.installation.teamId, [
              row.projectId,
            ]);
          await tx.githubRepository.deleteMany({ where: { id: row.id } });
          return true;
          // It may wait for the installation's list (60 s) or a switch of the check: not the default 5 s
        },
        { timeout: 60_000, maxWait: 10_000 }
      );
      if (purged) repositories++;
    } catch (error) {
      failed++;
      logger.error('GitHub App dropped repository purge failed', {
        metadata: { kind: errorKind(error) },
      });
    }
  }
  return { repositories, projects, failed };
}

/** A workflow finding that was closed (a check no longer found it) is kept this long, then deleted. */
export const CLOSED_FINDING_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Deletes the workflow findings closed more than 90 days ago (ADR-0028 section 3). An open finding is never touched; a
 * finding that comes back after the delete is a new row (and a new `openedAt`).
 */
export async function purgeClosedWorkflowFindings(
  db: PrismaClient,
  now: () => Date
) {
  const cutoff = new Date(now().getTime() - CLOSED_FINDING_RETENTION_MS);
  const { count } = await db.workflowFinding.deleteMany({
    where: { resolvedAt: { not: null, lt: cutoff } },
  });
  return count;
}

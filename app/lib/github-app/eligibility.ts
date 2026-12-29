/**
 * When something of the GitHub App may be synced, in ONE place (ADR-0026 sections 3 and 4): the pickup, the daily mark
 * and the check made under the lock all use these conditions, so a row that the pickup takes is a row the sync accepts
 * (and one that is not eligible is never picked again and again).
 *
 * Pure of the database client: Prisma `where` fragments for the installation, and a SQL fragment for a repository (the
 * match of the project's team with the installation's team cannot be written as a Prisma filter).
 */
import { Prisma } from '@/lib/generated/prisma/client';

/** A team that is live. */
export const ACTIVE_TEAM = { isActive: true, deletedAt: null } as const;

/** An installation whose repositories are synced: not removed, not suspended, of a live team. */
export const SYNCABLE_INSTALLATION = {
  removedAt: null,
  suspendedAt: null,
  team: ACTIVE_TEAM,
} satisfies Prisma.GithubInstallationWhereInput;

/**
 * An installation whose repository list is read: also a suspended one, because the mark that was set may be the
 * unsuspend (GitHub is asked what it is now before anything is listed).
 */
export const LISTABLE_INSTALLATION = {
  removedAt: null,
  team: ACTIVE_TEAM,
} satisfies Prisma.GithubInstallationWhereInput;

/**
 * The repositories a team's workflow findings and vendor candidates come from (ADR-0028 section 3), in one place: an
 * installation of THIS team that is live and has the check on, a repository that is switched on, and a project of this
 * team that is not deleted. `project.teamId = installation.teamId` is both ids being `teamId`.
 */
export const teamEligibleRepositoryWhere = (
  teamId: string
): Prisma.GithubRepositoryWhereInput => ({
  enabled: true,
  project: { is: { teamId, deletedAt: null } },
  installation: {
    ...SYNCABLE_INSTALLATION,
    teamId,
    workflowScanEnabledAt: { not: null },
  },
});

/**
 * Whether the team has an installation that is not removed and has the check on: only then does "the check is stopped"
 * (the flag is off) concern the team, and the screens say it.
 */
export async function teamHasWorkflowInstallation(
  tx: Pick<Prisma.TransactionClient, 'githubInstallation'>,
  teamId: string
): Promise<boolean> {
  return (
    (await tx.githubInstallation.count({
      where: { teamId, removedAt: null, workflowScanEnabledAt: { not: null } },
    })) > 0
  );
}

/**
 * The flag of the workflow check (ADR-0028 section 5), read the same way by the worker and the web: on only for
 * exactly `true`.
 */
export function workflowScanFlagEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] === 'true';
}

/**
 * The flag of the GitHub App sync (ADR-0026 section 3), read the same way by the worker (which runs the sync) and the
 * web (which refuses to take a request for it while it is off): on only for exactly `true`.
 */
export function githubAppSyncFlagEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['GITHUB_APP_SYNC_ENABLED'] === 'true';
}

/** The repository conditions that Prisma can express (the daily mark). */
export const SYNCABLE_REPOSITORY = {
  enabled: true,
  project: { is: { deletedAt: null } },
  installation: SYNCABLE_INSTALLATION,
} satisfies Prisma.GithubRepositoryWhereInput;

/**
 * The same conditions plus `project.teamId = installation.teamId`, as SQL on `github_repositories r`. The aliases are
 * fixed: `r` (repository), `i` (installation), `p` (project), `t` (team).
 */
export const ELIGIBLE_REPOSITORY_FROM = Prisma.sql`
  github_repositories r
  JOIN github_installations i ON i.id = r."installationId"
  JOIN supply_chain_projects p ON p.id = r."projectId"
  JOIN teams t ON t.id = i."teamId"`;

export const ELIGIBLE_REPOSITORY_WHERE = Prisma.sql`
  r.enabled
  AND i."removedAt" IS NULL AND i."suspendedAt" IS NULL
  AND p."deletedAt" IS NULL
  AND t."isActive" AND t."deletedAt" IS NULL
  AND p."teamId" = i."teamId"`;

export async function isRepositoryEligible(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  id: string
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ ok: boolean }>>`
    SELECT TRUE AS ok FROM ${ELIGIBLE_REPOSITORY_FROM}
    WHERE r.id = ${id} AND ${ELIGIBLE_REPOSITORY_WHERE}`;
  return rows.length === 1;
}

/**
 * The project of the repository `FOR KEY SHARE`: the lock a foreign key check takes, taken up front so that a writer
 * of the repository's row locks the project first, in the order of a project's deletion (project, then repository).
 */
export async function lockRepositoryProject(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  id: string
): Promise<void> {
  await tx.$queryRaw`
    SELECT p.id FROM supply_chain_projects p
    JOIN github_repositories r ON r."projectId" = p.id
    WHERE r.id = ${id}
    FOR KEY SHARE OF p`;
}

export async function isInstallationListable(
  tx: Pick<Prisma.TransactionClient, 'githubInstallation'>,
  id: string
): Promise<boolean> {
  return (
    (await tx.githubInstallation.count({
      where: { id, ...LISTABLE_INSTALLATION },
    })) === 1
  );
}

/**
 * Reading the GitHub connections of a team and turning one repository on or off (ADR-0026 §4). Reading needs an
 * active membership, changing needs OWNER / ADMIN. "No such repository" and "not allowed" are one outcome (null), so
 * a caller cannot tell another team's repository from a missing one. GitHub's ids are BigInt in the database and
 * strings in every response.
 */
import { z } from 'zod';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { TeamMemberRole } from '@/lib/generated/prisma/client';
import { githubAppSyncEnabled, workflowScanEnabled } from './config';
import { WORKFLOW_COLUMNS_RESET, deleteWorkflowData } from './workflow-scan';
import { findManagedInstallation } from './managed-installation';
import { readLockfileDetail, type SyncDetailRead } from './lockfile-detail';
import {
  readWorkflowScanStatus,
  type InstallationState,
  type WorkflowScanStatus,
} from '@/app/lib/github-app/sync-status';
import {
  IdSchema,
  activeRole,
  isManagerRole,
  recordAudit,
  type AuditContext,
} from '@/app/lib/supply-chain/management';

export const ListQuerySchema = z
  .object({ teamId: z.uuid().optional() })
  .strict();
export const SetEnabledSchema = z.object({ enabled: z.boolean() }).strict();

/** At most this many repositories per installation in one response (the screen pages later). */
export const REPOSITORY_LIMIT = 500;

export type { InstallationState };

/**
 * What the last sync checked and left unchecked (ADR-0026 section 11), built only through `readLockfileDetail`
 * (fail-closed, gated by the status): a raw column value never leaves here.
 */
export interface LockfileDetailView {
  /** The name of the lockfile that was matched: only a name the App reads, only for an `ok` row. */
  checked: string | null;
  /** The column held a value that is not a name the App reads: no name is shown, and it is not "none". */
  checkedUnknown: boolean;
  /** Known names left unchecked, in stored order. Empty with `uncheckedKnown` false means "not known", not "none". */
  unchecked: string[];
  uncheckedKnown: boolean;
  /** Entries dropped because this version does not know them (the strings are never returned). */
  unknownCount: number;
  /** Row-level reasons (the closed set), and `unknown` for one this version does not know. */
  reasons: SyncDetailRead[];
}

export interface RepositoryView {
  id: string;
  githubRepositoryId: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  enabled: boolean;
  syncStatus: string;
  lastSyncedAt: Date | null;
  projectId: string | null;
  /** A sync was asked for (a push or a switch-on) and the worker has not picked it up yet. */
  syncPending: boolean;
  /** The project this repository was synced into is deleted: it cannot be switched on again. */
  projectDeleted: boolean;
  /** The state of the workflow check (ADR-0028 section 4). A value this version does not know reads as `error`. */
  workflowScanStatus: WorkflowScanStatus;
  lockfile: LockfileDetailView;
}

export interface ConnectionView {
  id: string;
  githubInstallationId: string;
  teamId: string;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  state: InstallationState;
  /** The worker has been asked to list the repositories and has not done it yet. */
  repositoriesSyncPending: boolean;
  /** When it was asked (null when nothing is waiting): the screen says so when the wait is long. */
  repositoriesSyncRequestedAt: Date | null;
  role: TeamMemberRole;
  /** Since when the workflow check is on for this installation (null: off). Turned on or off by OWNER / ADMIN. */
  workflowScanEnabledAt: Date | null;
  /** The environment's flag (`GITHUB_APP_WORKFLOW_SCAN_ENABLED`): while it is off the check is stopped everywhere. */
  workflowScanAvailable: boolean;
  repositories: RepositoryView[];
}

export const installationState = (row: {
  removedAt: Date | null;
  suspendedAt: Date | null;
}): InstallationState =>
  row.removedAt ? 'removed' : row.suspendedAt ? 'suspended' : 'active';

export function lockfileView(
  row: Parameters<typeof readLockfileDetail>[0]
): LockfileDetailView {
  const read = readLockfileDetail(row);
  return {
    checked:
      read.checkedLockfile.kind === 'known' ? read.checkedLockfile.name : null,
    checkedUnknown: read.checkedLockfile.kind === 'unknown',
    unchecked: read.unchecked.known ? read.unchecked.names : [],
    uncheckedKnown: read.unchecked.known,
    unknownCount: read.unchecked.known ? read.unchecked.unknownCount : 0,
    reasons: read.reasons,
  };
}

export async function listConnections(
  db: PrismaClient,
  userId: string,
  teamId?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConnectionView[]> {
  const workflowScanAvailable = workflowScanEnabled(env);
  const rows = await db.githubInstallation.findMany({
    where: {
      ...(teamId ? { teamId } : {}),
      team: {
        deletedAt: null,
        isActive: true,
        members: { some: { userId, leftAt: null } },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: {
      id: true,
      githubInstallationId: true,
      teamId: true,
      accountLogin: true,
      accountType: true,
      repositorySelection: true,
      removedAt: true,
      suspendedAt: true,
      repositoriesSyncRequestedAt: true,
      workflowScanEnabledAt: true,
      team: {
        select: {
          members: { where: { userId, leftAt: null }, select: { role: true } },
        },
      },
      repositories: {
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
        take: REPOSITORY_LIMIT,
        select: {
          id: true,
          githubRepositoryId: true,
          fullName: true,
          private: true,
          defaultBranch: true,
          enabled: true,
          syncStatus: true,
          lastSyncedAt: true,
          projectId: true,
          syncRequestedAt: true,
          workflowScanStatus: true,
          checkedLockfile: true,
          uncheckedLockfiles: true,
          syncDetails: true,
          project: { select: { deletedAt: true } },
        },
      },
    },
  });
  return rows.map(row => ({
    id: row.id,
    githubInstallationId: row.githubInstallationId.toString(),
    teamId: row.teamId,
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    repositorySelection: row.repositorySelection,
    state: installationState(row),
    repositoriesSyncPending: row.repositoriesSyncRequestedAt !== null,
    repositoriesSyncRequestedAt: row.repositoriesSyncRequestedAt,
    role: row.team.members[0]!.role,
    workflowScanEnabledAt: row.workflowScanEnabledAt,
    workflowScanAvailable,
    repositories: row.repositories.map(
      ({
        syncRequestedAt,
        project,
        workflowScanStatus,
        checkedLockfile,
        uncheckedLockfiles,
        syncDetails,
        ...r
      }) => ({
        ...r,
        lockfile: lockfileView({
          syncStatus: r.syncStatus,
          checkedLockfile,
          uncheckedLockfiles,
          syncDetails,
        }),
        githubRepositoryId: r.githubRepositoryId.toString(),
        workflowScanStatus: readWorkflowScanStatus(workflowScanStatus),
        syncPending: syncRequestedAt !== null,
        projectDeleted: project?.deletedAt != null,
      })
    ),
  }));
}

/** Switching a repository off deletes what its check kept: more than the default 5 seconds for a large one. */
const SWITCH_TRANSACTION = { timeout: 15_000, maxWait: 10_000 } as const;

export type SetEnabledResult =
  | { ok: true; enabled: boolean }
  | {
      ok: false;
      reason: 'not-found' | 'forbidden' | 'removed' | 'project-deleted';
    };

/**
 * Turning a repository on asks for a sync (the same hint a push gives); turning it off only stops the worker. A
 * removed installation cannot be switched on: there is nothing left to sync.
 */
export async function setRepositoryEnabled(
  db: PrismaClient,
  userId: string,
  repositoryId: string,
  enabled: boolean,
  audit: AuditContext,
  now: Date
): Promise<SetEnabledResult> {
  if (!IdSchema.safeParse(repositoryId).success)
    return { ok: false, reason: 'not-found' };
  return db.$transaction(async tx => {
    const repo = await tx.githubRepository.findUnique({
      where: { id: repositoryId },
      select: {
        id: true,
        installationId: true,
        projectId: true,
        installation: { select: { teamId: true, removedAt: true } },
        project: { select: { deletedAt: true } },
      },
    });
    if (!repo) return { ok: false, reason: 'not-found' } as const;
    const role = await activeRole(tx, userId, repo.installation.teamId);
    if (!role) return { ok: false, reason: 'not-found' } as const;
    if (!isManagerRole(role))
      return { ok: false, reason: 'forbidden' } as const;
    if (enabled && repo.installation.removedAt)
      return { ok: false, reason: 'removed' } as const;
    // Deleting a project turned the repository off; switching it on again would sync into a deleted project
    if (enabled && (!repo.project || repo.project.deletedAt))
      return { ok: false, reason: 'project-deleted' } as const;
    if (enabled) {
      // Read again under the locks (lock order: installation, project, repository): a removal, a project's deletion
      // or a purge that committed after the reads above is seen, and a repository is never switched on into a deleted
      // project (tracked CRO-5). The project FOR NO KEY UPDATE, not FOR KEY SHARE: it waits for the purge of a dropped
      // repository, which holds the project the same way and then deletes it
      const installation = await tx.$queryRaw<Array<{ live: boolean }>>`
        SELECT ("removedAt" IS NULL) AS live FROM github_installations
        WHERE id = ${repo.installationId} FOR SHARE`;
      if (installation[0]?.live !== true)
        return { ok: false, reason: 'removed' } as const;
      const project = repo.projectId
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM supply_chain_projects
            WHERE id = ${repo.projectId} AND "deletedAt" IS NULL
            FOR NO KEY UPDATE`
        : [];
      if (project.length !== 1)
        return { ok: false, reason: 'project-deleted' } as const;
      const { count } = await tx.githubRepository.updateMany({
        where: { id: repo.id, projectId: repo.projectId },
        data: { enabled: true, syncRequestedAt: now },
      });
      if (count === 0) return { ok: false, reason: 'not-found' } as const;
    } else {
      // Switching a repository off ends its workflow check (ADR-0028 section 3): what the check kept of it goes in the
      // same transaction. Lock order as the worker's: the installation row, then the repository's
      await tx.$queryRaw`SELECT id FROM github_installations WHERE id = ${repo.installationId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM github_repositories WHERE id = ${repo.id} FOR UPDATE`;
      await tx.githubRepository.update({
        where: { id: repo.id },
        data: { enabled: false, ...WORKFLOW_COLUMNS_RESET },
      });
      await deleteWorkflowData(tx, { id: repo.id });
    }
    await recordAudit(
      tx,
      audit,
      enabled ? 'github.repository.enable' : 'github.repository.disable',
      'github_repository',
      repo.id,
      {
        repositoryId: repo.id,
        installationId: repo.installationId,
        teamId: repo.installation.teamId,
      }
    );
    return { ok: true, enabled } as const;
  }, SWITCH_TRANSACTION);
}

/** The `audit_logs.action` of a team asking for the repository list again (not an H2 milestone). */
export const REPOSITORY_LIST_REQUEST_AUDIT = 'github.repository_list.request';

/**
 * A request is not taken again within this long of the last one for the same installation (its audit row): without
 * it, a script could have the worker list the repositories on every one-minute tick (SEC-1 / TPA-4).
 */
export const REPOSITORY_LIST_REQUEST_COOLDOWN_MS = 10 * 60 * 1000;

export type RequestRepositoryListResult =
  /** `requested: false`: a list is already waiting, or the last request was within the cooldown */
  | { ok: true; requested: boolean }
  | { ok: false; reason: 'not-found' | 'forbidden' | 'removed' | 'stopped' };

/**
 * A team OWNER / ADMIN asks the worker to list an installation's repositories again (ADR-0026 section 3): the way back
 * when a webhook did not arrive (a repository added on GitHub, an unsuspend). It only sets the mark the worker's
 * one-minute tick picks up; GitHub is not called here. A mark that is already set is left as it is (`requested:
 * false`): overwriting it would not match the worker's clearing of a list in progress, push the installation back in
 * the queue and hide the "slow" notice. A request made while the worker is listing is absorbed by that list (ask
 * again after the cooldown). Not taken again within the cooldown of the last request. A suspended installation is
 * accepted, as the worker lists it too. Audited only when the mark is set. The web refuses by its own sync
 * flag (`env`), whatever the worker is doing: while it is off the request is refused (`stopped`) after the installation
 * checks and before anything is read or written: no mark, no audit, and a mark that is already set stays as it is.
 */
export async function requestRepositoryList(
  db: PrismaClient,
  userId: string,
  installationId: string,
  audit: AuditContext,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): Promise<RequestRepositoryListResult> {
  return db.$transaction(async tx => {
    const found = await findManagedInstallation(tx, userId, installationId);
    // `=== false`: the codebase builds without strictNullChecks, where a truthiness test does not narrow the union
    if (found.ok === false) return { ok: false, reason: found.reason } as const;
    const { row } = found;
    if (row.removedAt) return { ok: false, reason: 'removed' } as const;
    if (!githubAppSyncEnabled(env))
      return { ok: false, reason: 'stopped' } as const;
    const recent = await tx.auditLog.findFirst({
      where: {
        action: REPOSITORY_LIST_REQUEST_AUDIT,
        resource: 'github_installation',
        resourceId: row.id,
        createdAt: {
          gt: new Date(now.getTime() - REPOSITORY_LIST_REQUEST_COOLDOWN_MS),
        },
      },
      select: { id: true },
    });
    if (recent) return { ok: true, requested: false } as const;
    const { count } = await tx.githubInstallation.updateMany({
      where: { id: row.id, removedAt: null, repositoriesSyncRequestedAt: null },
      data: { repositoriesSyncRequestedAt: now },
    });
    if (count === 1)
      await recordAudit(
        tx,
        audit,
        REPOSITORY_LIST_REQUEST_AUDIT,
        'github_installation',
        row.id,
        { installationId: row.id, teamId: row.teamId }
      );
    return { ok: true, requested: count === 1 } as const;
  });
}

/**
 * Sync of an installation's repository list (ADR-0026 sections 2 and 3): the worker settles what the installation is now
 * with GitHub, lists the repositories it can see, creates the repository rows and their projects (at most 50 enabled
 * ones per installation), and clears the installation's mark only if it still holds the value picked up. The web never
 * creates a repository row and never writes `removedAt` / `suspendedAt`.
 *
 * As in repo-sync, the advisory lock is held while GitHub is called; the writes are one short transaction after.
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import { withAdvisoryLock } from '@/app/lib/database/advisory-lock';
import { logger } from '@/app/lib/monitoring/logger';
import { GithubApiError } from './client';
import {
  appJwt,
  idString,
  INSTALLATION_LOCK_NAMESPACE,
  type SyncDeps,
} from './deps';
import { isInstallationListable } from './eligibility';
import { errorKind } from './error-kind';
import { baseSlug, SLUG_PREFIX_LENGTH, uniqueSlug } from './slug';
import { SYNC_STATUS, WORKFLOW_INPUT_RESET } from './sync-status';
import { WORKFLOW_SCAN_VERSION } from './workflow-scan';

export const MAX_REPOSITORIES_PER_INSTALLATION = 50;
const TX_TIMEOUT_MS = 60_000;

export type InstallationSyncResult =
  | {
      result:
        | 'busy'
        | 'ineligible'
        | 'failed'
        | 'throttled'
        | 'removed'
        | 'suspended';
    }
  | { result: 'synced'; created: number; updated: number; vanished: number };

type Db = Pick<
  Prisma.TransactionClient,
  'githubInstallation' | 'githubRepository'
>;

export type Probe = 'active' | 'suspended' | 'gone' | 'failed';

interface InstallationRef {
  id: string;
  githubInstallationId: bigint;
  suspendedAt: Date | null;
}

/** Asks GitHub (`GET /app/installations/{id}`) what the installation is now. Writes nothing. */
export async function probeInstallation(
  deps: SyncDeps,
  installation: InstallationRef
): Promise<Probe> {
  try {
    const state = await deps.client.getInstallation(
      await appJwt(deps),
      installation.githubInstallationId
    );
    deps.gate.recordProbe(true);
    return state.suspended ? 'suspended' : 'active';
  } catch (error) {
    deps.gate.record(installation.githubInstallationId, error);
    if (error instanceof GithubApiError && error.kind === 'not-found') {
      deps.gate.recordProbe(false);
      return 'gone';
    }
    logger.warn('GitHub App installation check failed', {
      metadata: {
        installationId: idString(installation.githubInstallationId),
        kind: errorKind(error),
      },
    });
    return 'failed';
  }
}

/**
 * Writes what a probe found. Gone -> `removedAt` (the start of the 30 days) and its repositories disabled (their
 * `projectId` stays), unless 404s pile up with no installation found at all (GitHub or the App's key misbehaving: then
 * nothing is written and the answer is `failed`). Suspended -> `suspendedAt`. Active again -> `suspendedAt` cleared and
 * the enabled repositories marked for a sync. Returns the state that holds afterwards.
 */
export async function applyProbe(
  deps: SyncDeps,
  db: Db,
  installation: InstallationRef,
  probe: Probe
): Promise<Probe> {
  const now = deps.now();
  if (probe === 'gone') {
    if (!deps.gate.removalAllowed()) {
      logger.error(
        'GitHub App installations answered 404 without any being found: nothing removed',
        {
          metadata: {
            installationId: idString(installation.githubInstallationId),
          },
        }
      );
      return 'failed';
    }
    await db.githubInstallation.update({
      where: { id: installation.id },
      data: { removedAt: now },
    });
    await db.githubRepository.updateMany({
      where: { installationId: installation.id },
      data: { enabled: false },
    });
  } else if (probe === 'suspended' && !installation.suspendedAt) {
    await db.githubInstallation.update({
      where: { id: installation.id },
      data: { suspendedAt: now },
    });
  } else if (probe === 'active' && installation.suspendedAt) {
    await db.githubInstallation.update({
      where: { id: installation.id },
      data: { suspendedAt: null },
    });
    // What was not synced during the suspension is synced now (a push in it was ignored)
    await db.githubRepository.updateMany({
      where: {
        installationId: installation.id,
        enabled: true,
        syncRequestedAt: null,
        project: { is: { deletedAt: null } },
      },
      data: { syncRequestedAt: now },
    });
  }
  return probe;
}

export async function syncInstallationRepositories(
  deps: SyncDeps,
  installationId: string
): Promise<InstallationSyncResult> {
  const locked = await withAdvisoryLock(
    deps.db,
    { namespace: INSTALLATION_LOCK_NAMESPACE, id: installationId },
    () => syncLocked(deps, installationId),
    { timeoutMs: 5 * 60 * 1000, keepAliveMs: deps.lockKeepAliveMs }
  );
  return locked.ran ? locked.value : { result: 'busy' };
}

async function syncLocked(
  deps: SyncDeps,
  installationId: string
): Promise<InstallationSyncResult> {
  if (!(await isInstallationListable(deps.db, installationId))) {
    deps.gate.installationSucceeded(installationId);
    return { result: 'ineligible' };
  }
  const installation = await deps.db.githubInstallation.findUnique({
    where: { id: installationId },
  });
  if (!installation) return { result: 'ineligible' };
  if (
    deps.gate.isDeferred(installationId) ||
    deps.gate.isBlocked(installation.githubInstallationId)
  )
    return { result: 'throttled' };
  const picked = installation.repositoriesSyncRequestedAt;
  const clearMark = () =>
    picked
      ? deps.db.githubInstallation.updateMany({
          where: { id: installationId, repositoriesSyncRequestedAt: picked },
          data: { repositoriesSyncRequestedAt: null },
        })
      : Promise.resolve();

  // The mark is a hint (installation.deleted / suspend / unsuspend / installation_repositories): GitHub is asked what
  // the installation is now before anything is listed
  const state = await applyProbe(
    deps,
    deps.db,
    installation,
    await probeInstallation(deps, installation)
  );
  if (state === 'failed') {
    deps.gate.installationFailed(installationId);
    return { result: 'failed' }; // the mark stays; the next try is after a pause, behind the installations that did not fail
  }
  if (state === 'gone' || state === 'suspended') {
    deps.gate.installationSucceeded(installationId);
    await clearMark();
    return { result: state === 'gone' ? 'removed' : 'suspended' };
  }

  let listed: Awaited<ReturnType<typeof deps.client.listRepositories>>;
  try {
    const token = await deps.client.createInstallationToken(
      await appJwt(deps),
      installation.githubInstallationId,
      { contents: false }
    );
    listed = await deps.client.listRepositories(
      token,
      MAX_REPOSITORIES_PER_INSTALLATION
    );
  } catch (error) {
    deps.gate.record(installation.githubInstallationId, error);
    deps.gate.installationFailed(installationId);
    logger.warn('GitHub App repository list failed', {
      metadata: {
        installationId: idString(installation.githubInstallationId),
        kind: errorKind(error),
      },
    });
    return { result: 'failed' };
  }
  deps.gate.installationSucceeded(installationId);
  const complete =
    listed.total <= MAX_REPOSITORIES_PER_INSTALLATION &&
    listed.repositories.length === listed.total;
  if (!complete)
    logger.info(
      'GitHub App installation has more repositories than the limit',
      {
        metadata: {
          installationId: idString(installation.githubInstallationId),
          total: listed.total,
        },
      }
    );

  await settleSiblings(deps, installation, listed.repositories);

  const result = await deps.db.$transaction(
    async tx => {
      // The installation's row first, then its repositories: the order of the sync's result (`workflowScanLock`, FOR
      // SHARE), of turning the workflow check on or off, and of the purge (ADR-0028 section 3). The other order could
      // deadlock with them
      await tx.$queryRaw`
        SELECT id FROM github_installations WHERE id = ${installationId} FOR NO KEY UPDATE`;
      const now = deps.now();
      const existing = await tx.githubRepository.findMany({
        where: { installationId },
      });
      const byGithubId = new Map(existing.map(r => [r.githubRepositoryId, r]));
      let enabled = existing.filter(r => r.enabled).length;
      const counts = { created: 0, updated: 0, vanished: 0 };
      for (const repo of listed.repositories) {
        const applied = await applyListedRepository(tx, {
          installation,
          now,
          repo,
          known: byGithubId.get(repo.githubRepositoryId),
          room: enabled < MAX_REPOSITORIES_PER_INSTALLATION,
        });
        if (applied === 'created' || applied === 'reenabled') enabled++;
        if (applied === 'created') counts.created++;
        else if (applied !== 'unchanged' && applied !== 'skipped')
          counts.updated++;
      }
      // Gone from the list: only when the whole list was read, otherwise a repository beyond the first 50 would look removed
      if (complete) {
        const present = new Set(
          listed.repositories.map(r => r.githubRepositoryId)
        );
        const gone = existing.filter(
          r => r.enabled && !present.has(r.githubRepositoryId)
        );
        if (gone.length > 0) {
          await tx.githubRepository.updateMany({
            where: { id: { in: gone.map(r => r.id) } },
            data: {
              enabled: false,
              syncStatus: SYNC_STATUS.notFound,
              syncRequestedAt: null,
              requestedSha: null,
            },
          });
          counts.vanished = gone.length;
        }
      }
      // Cleared only if still the value picked up: a request that came during the listing stays
      if (picked)
        await tx.githubInstallation.updateMany({
          where: { id: installationId, repositoriesSyncRequestedAt: picked },
          data: { repositoriesSyncRequestedAt: null },
        });
      return counts;
    },
    { timeout: TX_TIMEOUT_MS, maxWait: 10_000 }
  );
  return { result: 'synced', ...result };
}

type Listed = Awaited<
  ReturnType<SyncDeps['client']['listRepositories']>
>['repositories'][number];
type RepositoryRow = Prisma.GithubRepositoryGetPayload<object>;

/**
 * Applies one listed repository: updates a known row (a rename, a new default branch), brings back a row that the list
 * had dropped, or creates a project and a row. Within a transaction; no network.
 */
export async function applyListedRepository(
  tx: Prisma.TransactionClient,
  args: {
    installation: { id: string; teamId: string; boundById: string | null };
    now: Date;
    repo: Listed;
    known: RepositoryRow | undefined;
    /** Fewer than the limit of enabled rows exist. */
    room: boolean;
  }
): Promise<'created' | 'updated' | 'reenabled' | 'unchanged' | 'skipped'> {
  const { installation, now, repo, known } = args;
  if (known) {
    // A row the list had dropped (not-found, disabled) is back in the selection
    if (!known.enabled) {
      if (known.syncStatus !== SYNC_STATUS.notFound || !args.room)
        return 'skipped';
      // A project that was deleted is not brought back (ADR-0026 section 4: only a new connection does that). Read under
      // FOR KEY SHARE before the repository's row is written (lock order: installation, project, repository): a
      // deletion that holds the project (FOR UPDATE) is waited for and then seen, so a row of a deleted project is
      // never switched on again (tracked CRO-5)
      const live = known.projectId
        ? (
            await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM supply_chain_projects
              WHERE id = ${known.projectId} AND "deletedAt" IS NULL
              FOR KEY SHARE`
          ).length
        : 0;
      if (live === 0) return 'skipped';
      await tx.githubRepository.update({
        where: { id: known.id },
        data: {
          enabled: true,
          syncStatus: SYNC_STATUS.pending,
          syncRequestedAt: now,
          fullName: repo.fullName,
          private: repo.private,
          defaultBranch: repo.defaultBranch,
          // A vendor may have been added to the catalog while the row was out of the selection: its hints are made
          // again. The input is cleared only under the current version (under an older one it keeps the baseline)
          lastHintLockfileSha: null,
          workflowIncompleteAt: null,
          ...(known.workflowScanVersion === WORKFLOW_SCAN_VERSION
            ? { workflowInputSha: null }
            : {}),
        },
      });
      return 'reenabled';
    }
    const changed =
      known.fullName !== repo.fullName ||
      known.private !== repo.private ||
      known.defaultBranch !== repo.defaultBranch;
    if (!changed) return 'unchanged';
    await tx.githubRepository.update({
      where: { id: known.id },
      data: {
        fullName: repo.fullName,
        private: repo.private,
        defaultBranch: repo.defaultBranch,
        // A new visibility changes what the workflow rules find (ADR-0028 section 2): the next sync checks again
        ...(known.private !== repo.private ? WORKFLOW_INPUT_RESET : {}),
        // A new default branch is a new ref to read
        ...(known.defaultBranch !== repo.defaultBranch
          ? { syncRequestedAt: now }
          : {}),
      },
    });
    return 'updated';
  }
  if (!args.room) return 'skipped';

  // A reinstall: the project of the same repository under a removed installation of the same team moves here
  const previous = await tx.githubRepository.findFirst({
    where: {
      githubRepositoryId: repo.githubRepositoryId,
      projectId: { not: null },
      installation: {
        teamId: installation.teamId,
        removedAt: { not: null },
        id: { not: installation.id },
      },
      project: { is: { deletedAt: null, teamId: installation.teamId } },
    },
    select: { id: true, projectId: true },
  });
  // The project's row before the old repository row (lock order: installation, project, repository, as a project's
  // deletion, the purge and the sync's result take them; the other order could deadlock with a deletion). FOR NO KEY
  // UPDATE, not FOR KEY SHARE: it waits for a purge that holds the project (FOR NO KEY UPDATE) and would delete it, so
  // this never holds the project while waiting for a repository row the purge holds. Read again under the lock: a
  // project deleted (or purged) meanwhile is not taken over, and a new one is made below
  // First the old installation's row (FOR SHARE), as the purge takes it first (FOR UPDATE): a list that takes over two
  // or more repositories of the same removed installation then never holds one project while the purge holds another
  if (previous?.projectId)
    await tx.$queryRaw`
      SELECT i.id FROM github_installations i
      JOIN github_repositories r ON r."installationId" = i.id
      WHERE r.id = ${previous.id}
      FOR SHARE OF i`;
  const taken =
    previous?.projectId &&
    (
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT p.id FROM supply_chain_projects p
        WHERE p.id = ${previous.projectId} AND p."deletedAt" IS NULL AND p."teamId" = ${installation.teamId}
        FOR NO KEY UPDATE OF p`
    ).length === 1;
  let projectId: string;
  if (previous?.projectId && taken) {
    await tx.githubRepository.update({
      where: { id: previous.id },
      data: { projectId: null },
    });
    projectId = previous.projectId;
  } else {
    const prefix = baseSlug(repo.fullName).slice(0, SLUG_PREFIX_LENGTH);
    const taken = new Set(
      (
        await tx.supplyChainProject.findMany({
          where: { teamId: installation.teamId, slug: { startsWith: prefix } },
          select: { slug: true },
        })
      ).map(p => p.slug)
    );
    const project = await tx.supplyChainProject.create({
      data: {
        teamId: installation.teamId,
        name: repo.fullName,
        slug: uniqueSlug(repo.fullName, taken),
        createdById: installation.boundById,
      },
      select: { id: true },
    });
    projectId = project.id;
  }
  const created = await tx.githubRepository.create({
    data: {
      installationId: installation.id,
      githubRepositoryId: repo.githubRepositoryId,
      fullName: repo.fullName,
      private: repo.private,
      defaultBranch: repo.defaultBranch,
      projectId,
      syncRequestedAt: now,
      syncStatus: SYNC_STATUS.pending,
    },
    select: { id: true },
  });
  // The vendor hints move with the project, with their times: a vendor the team passed over stays passed over (ADR-0028
  // section 3)
  if (previous?.projectId && taken)
    await tx.githubRepositoryVendorHint.updateMany({
      where: { repositoryId: previous.id },
      data: { repositoryId: created.id },
    });
  return 'created';
}

/**
 * TPA-9: another installation of the same team that still looks active but holds a row of a repository now listed here
 * (a reinstall whose uninstall event was lost) is asked about first, so that its project can be taken over.
 */
async function settleSiblings(
  deps: SyncDeps,
  installation: { id: string; teamId: string },
  listed: Listed[]
): Promise<void> {
  const siblings = await deps.db.githubInstallation.findMany({
    where: {
      teamId: installation.teamId,
      id: { not: installation.id },
      removedAt: null,
      repositories: {
        some: {
          githubRepositoryId: { in: listed.map(r => r.githubRepositoryId) },
          projectId: { not: null },
        },
      },
    },
    select: { id: true, githubInstallationId: true, suspendedAt: true },
  });
  for (const sibling of siblings)
    await applyProbe(
      deps,
      deps.db,
      sibling,
      await probeInstallation(deps, sibling)
    );
}

export interface ReconcileTotals {
  checked: number;
  removed: number;
  suspended: number;
  resumed: number;
  /** Stopped early: GitHub asked everyone to wait. */
  stopped: boolean;
  /** 404s that were not written (they came with no installation found at all). */
  withheld: number;
}

/**
 * Daily: asks GitHub about every installation that is not removed (a lost webhook is made up for here). All are probed
 * first and written after, so that a run in which GitHub answers 404 for everything removes nothing. A rate limit stops
 * the run.
 */
export async function reconcileInstallations(
  deps: SyncDeps
): Promise<ReconcileTotals> {
  const totals: ReconcileTotals = {
    checked: 0,
    removed: 0,
    suspended: 0,
    resumed: 0,
    stopped: false,
    withheld: 0,
  };
  const installations = await deps.db.githubInstallation.findMany({
    where: { removedAt: null },
    select: { id: true, githubInstallationId: true, suspendedAt: true },
  });
  const probes: Array<[InstallationRef, Probe]> = [];
  for (const installation of installations) {
    if (
      deps.gate.allBlocked() ||
      deps.gate.isBlocked(installation.githubInstallationId)
    ) {
      totals.stopped = true;
      break;
    }
    probes.push([installation, await probeInstallation(deps, installation)]);
  }
  for (const [installation, probe] of probes) {
    if (probe === 'failed') continue;
    const state = await applyProbe(deps, deps.db, installation, probe);
    if (state === 'failed') {
      totals.withheld++;
      continue;
    }
    totals.checked++;
    if (state === 'gone') totals.removed++;
    else if (state === 'suspended' && !installation.suspendedAt)
      totals.suspended++;
    else if (state === 'active' && installation.suspendedAt) {
      totals.resumed++;
      // Its repository list is read again (the hint path clears its own mark after listing)
      await deps.db.githubInstallation.update({
        where: { id: installation.id },
        data: { repositoriesSyncRequestedAt: deps.now() },
      });
    }
  }
  return totals;
}

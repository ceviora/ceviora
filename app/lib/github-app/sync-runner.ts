/**
 * One round of the sync worker (ADR-0026 section 3): the one-minute pickup of the marks, and the daily job. The
 * BullMQ wiring is in app/workers/github-app-sync-worker.ts; this file takes its dependencies so a test can run a
 * round against a real database with a fake GitHub.
 */

import { logger } from '@/app/lib/monitoring/logger';
import type { SyncDeps } from './deps';
import {
  ELIGIBLE_REPOSITORY_FROM,
  ELIGIBLE_REPOSITORY_WHERE,
  LISTABLE_INSTALLATION,
} from './eligibility';
import { errorKind } from './error-kind';
import {
  reconcileInstallations,
  syncInstallationRepositories,
} from './installation-sync';
import {
  deleteExpiredInstallStates,
  markDailyReconcile,
  purgeClosedWorkflowFindings,
  purgeDeletedProjectFindings,
  purgeDroppedRepositories,
  purgeRemovedInstallations,
  removeInstallationsOfDeletedTeams,
} from './maintenance';
import { githubSyncResults } from './metrics';
import { ERROR_RETRY_AFTER_MS, syncRepository } from './repo-sync';

export const INSTALLATIONS_PER_TICK = 10;
export const REPOSITORIES_PER_TICK = 20;
/** At most this many repositories of one installation per tick while others wait: a first, large install is spread. */
export const REPOSITORIES_PER_INSTALLATION_PER_TICK = 5;
/** Repositories synced at once. */
export const SYNC_CONCURRENCY = 2;
/**
 * The opt-in poll (ADR-0026 section 3) marks at most this many repositories per tick, and only into room the marks of
 * the web left: the poll never delays a push.
 */
export const POLL_REPOSITORIES_PER_ROUND = 5;
/** A tick runs every minute and its syncs finish a few seconds after it starts: without this, one minute means two. */
const POLL_TICK_SLACK_MS = 30_000;

interface Candidate {
  id: string;
  installationId: string;
  githubInstallationId: bigint;
}

/**
 * The repositories to sync now, from the same conditions the sync accepts (`eligibility.ts`). Pushes (a `requestedSha`)
 * come before the daily marks; a transient failure waits ERROR_RETRY_AFTER_MS unless a newer push marked it again. A
 * workflow check that failed or was cut (ADR-0028) waits the same: its mark is kept, and every pickup would read
 * `.github` again.
 */
async function pickRepositories(
  deps: SyncDeps,
  now: Date
): Promise<Candidate[]> {
  const retryBefore = new Date(
    now.getTime() - ERROR_RETRY_AFTER_MS
  ).toISOString();
  const held = deps.gate.blockedInstallations();
  const rows = await deps.db.$queryRaw<
    Array<{ id: string; installationId: string; githubInstallationId: bigint }>
  >`
    SELECT r.id, r."installationId", i."githubInstallationId"
    FROM ${ELIGIBLE_REPOSITORY_FROM}
    WHERE ${ELIGIBLE_REPOSITORY_WHERE}
      AND r."syncRequestedAt" IS NOT NULL
      AND ((r."syncStatus" <> 'error'
            AND NOT (${deps.workflowScan === true} AND i."workflowScanEnabledAt" IS NOT NULL
                     AND r."workflowScanStatus" IN ('error', 'partial')))
           OR r."lastSyncedAt" IS NULL
           OR r."lastSyncedAt" < ${retryBefore}::timestamp OR r."syncRequestedAt" > r."lastSyncedAt")
      AND NOT (i."githubInstallationId" = ANY(${held}::bigint[]))
    ORDER BY (r."requestedSha" IS NULL), r."syncRequestedAt" ASC
    LIMIT ${REPOSITORIES_PER_TICK * 5}`;
  const candidates = rows.filter(
    r => !deps.gate.isBlocked(r.githubInstallationId)
  );

  // First the per-installation share; when room is left (nothing else waits), the rest up to the tick's limit
  const per = new Map<string, number>();
  const first: Candidate[] = [];
  const rest: Candidate[] = [];
  for (const c of candidates) {
    const n = per.get(c.installationId) ?? 0;
    per.set(c.installationId, n + 1);
    (n < REPOSITORIES_PER_INSTALLATION_PER_TICK ? first : rest).push(c);
  }
  return [...first, ...rest].slice(0, REPOSITORIES_PER_TICK);
}

interface PolledCandidate extends Candidate {
  githubRepositoryId: bigint;
  /** The head it had when it was chosen: the log of a new head compares with it after the sync. */
  lastSyncedSha: string | null;
}

/**
 * The poll's candidates, oldest check first, in one query. The installations that a primary limit holds now are left
 * out in SQL, so they cannot fill the rows. The comment is how a test finds this query.
 */
async function readPollCandidates(
  deps: SyncDeps,
  dueBefore: string,
  want: number
): Promise<PolledCandidate[]> {
  const held = deps.gate.blockedInstallations();
  return deps.db.$queryRaw<PolledCandidate[]>`
    /* github-app-poll-mark */
    SELECT r.id, r."installationId", i."githubInstallationId", r."githubRepositoryId", r."lastSyncedSha"
    FROM ${ELIGIBLE_REPOSITORY_FROM}
    WHERE ${ELIGIBLE_REPOSITORY_WHERE}
      AND r."syncRequestedAt" IS NULL
      AND (r."syncStatus" IN ('ok', 'no-lockfile')
        OR (r."syncStatus" = 'unsupported-lockfile' AND r."lastLockfileSha" IS NULL))
      AND r."lastSyncedAt" < ${dueBefore}::timestamp
      AND NOT (i."githubInstallationId" = ANY(${held}::bigint[]))
    ORDER BY r."lastSyncedAt" ASC, r.id ASC
    LIMIT ${want}`;
}

/**
 * The opt-in poll (GITHUB_APP_POLL_INTERVAL_MS): marks, and only marks, the repositories whose last check is older than
 * the interval, oldest first, so that the sync that follows asks GitHub for the head (three requests when it is the
 * one already synced). Only a repository whose unchanged head ends the sync without reading a file is a candidate: `ok`,
 * `no-lockfile`, and `unsupported-lockfile` known by a name only (no lockfile sha: nothing was read; one that was read
 * and not understood is left out, so that it is not read again at every interval). A failed one keeps the waits it has, and `requestedSha` stays null: a push mark is never rewritten.
 * Nothing here talks to GitHub or reads a token. A failure is logged and no repository is added.
 */
async function markPollDue(
  deps: SyncDeps,
  now: Date,
  room: number
): Promise<PolledCandidate[]> {
  // A secondary limit that started during this tick: nothing is marked for a sync that would not run
  if (deps.gate.allBlocked()) return [];
  const interval = deps.pollIntervalMs ?? 0;
  const want = Math.min(room, POLL_REPOSITORIES_PER_ROUND);
  if (interval < 1 || want < 1) return [];
  try {
    const dueBefore = new Date(
      now.getTime() - interval + POLL_TICK_SLACK_MS
    ).toISOString();
    const due = await readPollCandidates(deps, dueBefore, want);
    if (due.length === 0) return [];
    // Only the rows this statement marked: a push that marked one meanwhile keeps its mark and its `requestedSha`
    const marked = await deps.db.$queryRaw<Array<{ id: string }>>`
      UPDATE github_repositories
      SET "syncRequestedAt" = ${now}::timestamp, "updatedAt" = ${now}::timestamp
      WHERE id = ANY(${due.map(r => r.id)}::text[])
        AND "syncRequestedAt" IS NULL AND enabled
      RETURNING id`;
    const ids = new Set(marked.map(r => r.id));
    return due.filter(r => ids.has(r.id));
  } catch (error) {
    logger.error('GitHub App poll mark failed', {
      metadata: { kind: errorKind(error) },
    });
    return [];
  }
}

/** After the syncs: a poll that found a head that no push had reported (one query; a failure is only not logged). */
async function logNewHeads(
  deps: SyncDeps,
  polled: Map<string, PolledCandidate>
): Promise<void> {
  if (polled.size === 0) return;
  try {
    const rows = await deps.db.githubRepository.findMany({
      where: { id: { in: [...polled.keys()] } },
      select: { id: true, lastSyncedSha: true },
    });
    for (const row of rows) {
      const before = polled.get(row.id);
      if (
        before &&
        row.lastSyncedSha &&
        row.lastSyncedSha !== before.lastSyncedSha
      )
        logger.info('GitHub App poll found a new head', {
          metadata: {
            repositoryId: String(before.githubRepositoryId),
            installationId: String(before.githubInstallationId),
          },
        });
    }
  } catch (error) {
    logger.warn('GitHub App poll could not read the heads', {
      metadata: { kind: errorKind(error) },
    });
  }
}

/**
 * The installations to list this tick (`INSTALLATIONS_PER_TICK`): the ones that did not fail, oldest mark first, and
 * only with room left, the ones that failed and have waited out their pause, the oldest failure first. A failing
 * installation never holds the front of the line (the marks in the database are not changed: their age is what the
 * alert and the screen show). One that waits out a pause, or is held by a limit, is left alone.
 */
async function installationsToList(deps: SyncDeps) {
  const failing = deps.gate.failingInstallations();
  const usable = (i: { id: string; githubInstallationId: bigint }) =>
    !deps.gate.isDeferred(i.id) && !deps.gate.isBlocked(i.githubInstallationId);
  const select = { id: true, githubInstallationId: true } as const;
  const healthy = (
    await deps.db.githubInstallation.findMany({
      where: {
        repositoriesSyncRequestedAt: { not: null },
        id: { notIn: [...failing, ...deps.gate.deferredInstallations()] },
        githubInstallationId: {
          notIn: deps.gate.blockedInstallations().map(id => BigInt(id)),
        },
        ...LISTABLE_INSTALLATION,
      },
      orderBy: { repositoriesSyncRequestedAt: 'asc' },
      take: INSTALLATIONS_PER_TICK * 5,
      select,
    })
  )
    .filter(usable)
    .slice(0, INSTALLATIONS_PER_TICK);
  const room = INSTALLATIONS_PER_TICK - healthy.length;
  const retryable = failing.filter(id => !deps.gate.isDeferred(id));
  if (room <= 0 || retryable.length === 0) return healthy;
  const marked = await deps.db.githubInstallation.findMany({
    where: {
      id: { in: retryable },
      repositoriesSyncRequestedAt: { not: null },
      ...LISTABLE_INSTALLATION,
    },
    select,
  });
  const byId = new Map(marked.map(i => [i.id, i]));
  // What is no longer marked or listable (answered elsewhere, removed) is not failing any more
  for (const id of retryable)
    if (!byId.has(id)) deps.gate.installationSucceeded(id);
  const again = retryable.flatMap(id => byId.get(id) ?? []).filter(usable);
  return [...healthy, ...again.slice(0, room)];
}

export async function runTick(deps: SyncDeps) {
  const now = deps.now();
  if (deps.gate.allBlocked())
    return { installations: 0, repositories: ['paused'] };
  const installations = await installationsToList(deps);
  for (const { id } of installations)
    await syncInstallationRepositories(deps, id).catch(error =>
      logger.error('GitHub App installation sync crashed', {
        metadata: { kind: errorKind(error) },
      })
    );

  const queue = await pickRepositories(deps, deps.now());
  // Into the room the marks left, never in front of them
  const polled = new Map<string, PolledCandidate>();
  if (queue.length < REPOSITORIES_PER_TICK)
    for (const c of await markPollDue(
      deps,
      deps.now(),
      REPOSITORIES_PER_TICK - queue.length
    )) {
      polled.set(c.id, c);
      queue.push(c);
    }
  const results: string[] = [];
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const outcome = await syncRepository(deps, next.id).catch(error => {
        logger.error('GitHub App repository sync crashed', {
          metadata: { kind: errorKind(error) },
        });
        return { result: 'crashed' as const };
      });
      results.push(outcome.result);
      githubSyncResults.inc({ result: outcome.result });
    }
  };
  await Promise.all(Array.from({ length: SYNC_CONCURRENCY }, lane));
  await logNewHeads(deps, polled);
  return { installations: installations.length, repositories: results };
}

export async function runDaily(deps: SyncDeps) {
  const now = deps.now();
  // Each step on its own: one that fails is logged and the others (and the finishing log) still run
  const step = async <T>(name: string, fallback: T, run: () => Promise<T>) => {
    try {
      return await run();
    } catch (error) {
      logger.error('GitHub App daily step failed', {
        metadata: { step: name, kind: errorKind(error) },
      });
      return fallback;
    }
  };
  // A deleted team starts the 30 days first, and its installations are then not asked about
  const teamDeleted = await step('team-deleted', 0, () =>
    removeInstallationsOfDeletedTeams(deps.db)
  );
  // GitHub next, so that a removed or suspended installation is not marked below
  const reconciled = await step('reconcile', null, () =>
    reconcileInstallations(deps)
  );
  const marked = await step('mark', null, () =>
    markDailyReconcile(deps.db, now)
  );
  const states = await step('install-states', 0, () =>
    deleteExpiredInstallStates(deps.db, now)
  );
  const purged = await step('purge-removed', null, () =>
    purgeRemovedInstallations(deps.db, deps.now)
  );
  const dropped = await step('purge-dropped', null, () =>
    purgeDroppedRepositories(deps.db, deps.now)
  );
  const deletedProjects = await step('purge-deleted-projects', null, () =>
    purgeDeletedProjectFindings(deps.db, deps.now)
  );
  const closedFindings = await step('purge-closed-findings', 0, () =>
    purgeClosedWorkflowFindings(deps.db, deps.now)
  );
  logger.info('GitHub App daily job finished', {
    metadata: {
      teamDeleted,
      reconciled,
      marked,
      states,
      purged,
      dropped,
      deletedProjects,
      closedFindings,
    },
  });
  return {
    teamDeleted,
    reconciled,
    marked,
    states,
    purged,
    dropped,
    deletedProjects,
    closedFindings,
  };
}

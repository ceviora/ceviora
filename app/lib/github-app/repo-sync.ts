/**
 * Sync of one repository (ADR-0026 section 3): the repository's default branch -> its head commit -> the root tree -> the
 * lockfile blob -> the dependency check.
 *
 * Exclusion between workers is an advisory lock on the repository (`withAdvisoryLock`: a transaction that only holds the
 * lock, kept alive). ADR-0026 names `FOR UPDATE SKIP LOCKED`; a row lock held across the GitHub calls would block the
 * web's push webhook (an UPDATE of the same row) for as long as the sync takes, so the same "skip what another worker
 * holds" is taken with an advisory lock. Nothing else is held while GitHub is called: eligibility is read first, and the
 * result is written in a short transaction after, so no data transaction sits idle during a slow call.
 *
 * The whole read-and-check has a deadline. The mark (`syncRequestedAt`) is cleared only if it still holds the value
 * picked up, and a transient failure keeps it. Nothing read from GitHub is kept: the lockfile text and the tree are
 * dropped when the function returns, and the installation token lives in a local variable.
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import { withAdvisoryLock } from '@/app/lib/database/advisory-lock';
import { logger } from '@/app/lib/monitoring/logger';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import {
  EcosystemMismatchError,
  GithubAppSubmissionRefused,
} from '@/app/lib/supply-chain/check-service';
import { lockfileEcosystem } from '@/app/lib/supply-chain/ecosystems';
import type { CheckResponse } from '@/app/lib/supply-chain/contract';
import {
  GithubApiError,
  isSafeBranch,
  MAX_LOCKFILE_BYTES,
  type RootTreeEntry,
} from './client';
import {
  appJwt,
  idString,
  REPOSITORY_LOCK_NAMESPACE,
  type SyncDeps,
} from './deps';
import { isRepositoryEligible, lockRepositoryProject } from './eligibility';
import { errorKind, isTransient, SyncDeadlineError } from './error-kind';
import {
  findLockfile,
  LockfileParseError,
  hasUnreadNpmLockfile,
  parseLockfileIsolated,
  type AppLockfileKind,
  type ParsedLockfile,
} from './lockfile';
import { readSyncDetails, readUncheckedLockfiles } from './sync-detail';
import {
  CHECKED_LOCKFILE_NAMES,
  READABLE_LOCKFILES,
  type LockfileEcosystem,
} from './lockfile-names';
import {
  DEFAULT_SYNCED_ECOSYSTEMS,
  knownRootNames,
  lockfileColumns,
  environmentReasons,
  type LockfileColumns,
  type SelectOptions,
} from './lockfile-select';
import {
  SYNC_STATUS,
  WORKFLOW_INPUT_RESET,
  WORKFLOW_SCAN_STATUS,
  type SyncStatus,
} from './sync-status';
import { WORKFLOW_SCAN_VERSION } from './workflow-scan';
import {
  isCompleteScan,
  workflowScanLock,
  writeWorkflowOutcome,
  type WorkflowOutcome,
} from './workflow-store';
import {
  dependencyHints,
  POSTPONED,
  readWorkflowsForSync,
} from './workflow-sync';

// The pickup's wait after a failed attempt (sync-status.ts, shared with the metrics)
export { ERROR_RETRY_AFTER_MS } from './sync-status';
export const SYNC_DEADLINE_MS = 90_000;
/** The result's transaction (findings of a workflow check included; their number is capped). */
export const WRITE_TIMEOUT_MS = 15_000;
/** The audit row of the first successful sync of a repository (ADR-0026 section 8). */
export const FIRST_SYNC_ACTION = GITHUB_AUDIT_ACTIONS.firstSyncSuccess;

export type RepoSyncResult =
  | { result: 'busy' | 'ineligible' | 'throttled' }
  | { result: 'unchanged' | 'synced' | 'failed'; status: SyncStatus };

function statusOfError(error: unknown): SyncStatus {
  if (error instanceof GithubApiError) {
    switch (error.kind) {
      case 'not-found':
        return SYNC_STATUS.notFound;
      case 'unauthorized':
      case 'forbidden':
        return SYNC_STATUS.forbidden;
      case 'too-large':
        return SYNC_STATUS.tooLarge;
      default:
        return SYNC_STATUS.error;
    }
  }
  return SYNC_STATUS.error;
}

interface Outcome {
  status: SyncStatus;
  /** The mark stays (a transient failure): the pickup retries after a pause. */
  keepMark: boolean;
  /** Kept as they were when absent (a failure does not forget what was last synced). */
  headSha?: string;
  blobSha?: string;
  /** No lockfile was read: the stored lockfile sha is cleared (the poll's sign of a repository it may take). */
  clearLockfile?: boolean;
  unchanged?: boolean;
  /** What GitHub says the repository is now. */
  repository?: { fullName: string; private: boolean; defaultBranch: string };
  componentCount?: number;
  /** The workflow check's result (ADR-0028), when it ran on this sync. */
  workflow?: WorkflowOutcome;
  /** The lockfile's components, when it was parsed on this sync (the vendor hints' dependencies). */
  components?: ReadonlyArray<{ name: string; direct?: boolean }>;
  /** See `hintsOfLockfile`: the npm hints are kept and their lockfile sha moves on (the workflow part writes it). */
  advanceHintSha?: boolean;
  /**
   * checkedLockfile / uncheckedLockfiles / syncDetails, written together and replacing the three (ADR-0026 section 11).
   * Only `ok`, `no-lockfile` and `unsupported-lockfile` set them; every other result (and the same-head skip) leaves
   * the columns as they were.
   */
  columns?: LockfileColumns;
}

const settled = (status: SyncStatus, rest: Partial<Outcome> = {}): Outcome => ({
  status,
  keepMark: false,
  ...rest,
});

export async function syncRepository(
  deps: SyncDeps,
  repositoryId: string
): Promise<RepoSyncResult> {
  const deadlineMs = deps.deadlineMs ?? SYNC_DEADLINE_MS;
  const locked = await withAdvisoryLock(
    deps.db,
    { namespace: REPOSITORY_LOCK_NAMESPACE, id: repositoryId },
    () => syncLocked(deps, repositoryId, deadlineMs),
    { timeoutMs: deadlineMs + 120_000, keepAliveMs: deps.lockKeepAliveMs }
  );
  return locked.ran ? locked.value : { result: 'busy' };
}

type RepoRow = Prisma.GithubRepositoryGetPayload<{
  include: { installation: true };
}>;

async function syncLocked(
  deps: SyncDeps,
  repositoryId: string,
  deadlineMs: number
): Promise<RepoSyncResult> {
  if (!(await isRepositoryEligible(deps.db, repositoryId)))
    return { result: 'ineligible' };
  const row = await deps.db.githubRepository.findUnique({
    where: { id: repositoryId },
    include: { installation: true },
  });
  if (!row || !row.projectId) return { result: 'ineligible' };
  if (deps.gate.isBlocked(row.installation.githubInstallationId))
    return { result: 'throttled' };

  const clock = deps.clock ?? Date.now;
  const stopAt = clock() + deadlineMs;
  const workflowOn = workflowScanOn(deps, row);
  let outcome: Outcome;
  let read: LockfilePart['read'];
  if (!isSafeBranch(row.defaultBranch)) {
    // A branch the check contract could not take: decided here, without a call to GitHub, and not retried
    outcome = settled(SYNC_STATUS.error);
  } else {
    try {
      // The deadline holds the lockfile part only: the workflow part has its own time, so it never costs this result
      const part = await withDeadline(deadlineMs, signal =>
        readAndCheckLockfile(deps, row, signal, workflowOn)
      );
      outcome = part.outcome;
      read = part.read;
    } catch (error) {
      if (error instanceof GithubAppSubmissionRefused)
        return { result: 'ineligible' };
      deps.gate.record(row.installation.githubInstallationId, error);
      // Only the kind of the failure: never the message (it can carry a path or a response), a token or the key
      logger.warn('GitHub App repository sync failed', {
        metadata: {
          repositoryId: idString(row.githubRepositoryId),
          installationId: idString(row.installation.githubInstallationId),
          kind: errorKind(error),
        },
      });
      outcome = {
        status: statusOfError(error),
        keepMark: isTransient(error),
      };
    }
  }
  if (workflowOn && read)
    outcome = await withWorkflow(deps, row, outcome, read, { stopAt, clock });

  let written: 'written' | 'ineligible';
  try {
    written = await writeOutcome(deps, row, outcome);
  } catch (error) {
    // The result could not be written: record the attempt on its own, so that the backoff still applies
    logger.error('GitHub App repository sync result was not written', {
      metadata: {
        repositoryId: idString(row.githubRepositoryId),
        kind: errorKind(error),
      },
    });
    await deps.db.githubRepository
      .updateMany({
        where: { id: repositoryId },
        data: { lastSyncedAt: deps.now(), syncStatus: SYNC_STATUS.error },
      })
      .catch(() => undefined);
    return { result: 'failed', status: SYNC_STATUS.error };
  }
  if (written === 'ineligible') return { result: 'ineligible' };
  if (outcome.status === SYNC_STATUS.ok)
    return {
      result: outcome.unchanged ? 'unchanged' : 'synced',
      status: outcome.status,
    };
  return { result: 'failed', status: outcome.status };
}

/** The result, in one short transaction that first checks that the repository is still eligible. */
async function writeOutcome(
  deps: SyncDeps,
  row: RepoRow,
  outcome: Outcome
): Promise<'written' | 'ineligible'> {
  const picked = row.syncRequestedAt;
  return deps.db.$transaction(
    async tx => {
      // Lock order: installation, project, repository. The installation's row first (the order of the purge, of the
      // installation's listing, of turning the check off and of switching a repository off), taken on every run so
      // that a purge of the installation never meets this transaction half way. Then the project's row FOR KEY SHARE,
      // before the repository's row is written: the findings written below take it anyway (their foreign key), and a
      // project's deletion locks the project before it switches the repository off, so taking it after the
      // repository could deadlock with that deletion
      const scanOn = await workflowScanLock(tx, row.installationId);
      const workflowOn = outcome.workflow ? scanOn : false;
      await lockRepositoryProject(tx, row.id);
      // The installation may have been removed or the project deleted while GitHub was being read. A switch-off that
      // commits after this read is caught where the repository's row is written (writeWorkflowOutcome)
      if (!(await isRepositoryEligible(tx, row.id))) return 'ineligible';
      const now = deps.now();
      const visibilityChanged =
        outcome.repository !== undefined &&
        outcome.repository.private !== row.private;
      await tx.githubRepository.update({
        where: { id: row.id },
        data: {
          lastSyncedAt: now,
          syncStatus: outcome.status,
          ...(outcome.headSha ? { lastSyncedSha: outcome.headSha } : {}),
          ...(outcome.blobSha ? { lastLockfileSha: outcome.blobSha } : {}),
          ...(outcome.clearLockfile ? { lastLockfileSha: null } : {}),
          ...(outcome.columns ?? {}),
          ...(outcome.repository ?? {}),
          // A new visibility changes what the rules find: the next sync checks the workflows again
          ...(visibilityChanged ? WORKFLOW_INPUT_RESET : {}),
        },
      });
      if (workflowOn && outcome.workflow)
        await writeWorkflowOutcome(tx, row.id, outcome.workflow, now, {
          headSha: outcome.headSha,
          blobSha: outcome.blobSha,
        });
      const keepMark =
        outcome.keepMark || (workflowOn && outcome.workflow?.keepMark === true);
      // Clear the mark only if it is the one picked up (a push during the sync stays); a transient failure keeps it
      if (picked && !keepMark)
        await tx.githubRepository.updateMany({
          where: { id: row.id, syncRequestedAt: picked },
          data: { syncRequestedAt: null, requestedSha: null },
        });
      if (
        outcome.status === SYNC_STATUS.ok &&
        row.syncStatus === SYNC_STATUS.pending
      )
        await tx.auditLog.create({
          data: {
            userId: null,
            action: FIRST_SYNC_ACTION,
            resource: 'github_repository',
            resourceId: row.id,
            // ids and a count only: no login, no repository name
            details: {
              installationId: idString(row.installation.githubInstallationId),
              repositoryId: idString(row.githubRepositoryId),
              ...(outcome.componentCount !== undefined
                ? { components: outcome.componentCount }
                : {}),
            },
          },
        });
      return 'written';
    },
    { timeout: WRITE_TIMEOUT_MS, maxWait: 10_000 }
  );
}

async function withDeadline<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new SyncDeadlineError();
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** `lastSeenAt` of the ref's head; false when there is no head to touch (the check must then run). */
async function touchHead(
  deps: SyncDeps,
  row: RepoRow,
  ref: string
): Promise<boolean> {
  const { count } = await deps.db.projectRefHead.updateMany({
    where: { projectId: row.projectId, ref },
    data: { lastSeenAt: deps.now() },
  });
  return count > 0;
}

/** Whether this repository's workflows are checked on this sync (the flag, and the installation turned it on). */
export function workflowScanOn(deps: SyncDeps, row: RepoRow): boolean {
  return (
    deps.workflowScan === true &&
    row.installation.workflowScanEnabledAt !== null
  );
}

/** What the lockfile part read that the workflow part needs (the token stays in memory for this sync only). */
interface LockfilePart {
  outcome: Outcome;
  /** Absent when the part ended before it knew the head (the workflow part then does nothing). */
  read?: {
    token: string;
    repository: NonNullable<Outcome['repository']>;
    /** null: the default branch has no commit (an empty repository). */
    headSha: string | null;
    /** The root tree, when it was read. */
    tree?: RootTreeEntry[];
    treeTruncated?: boolean;
  };
}

/** The workflow check's last result is complete, under this version, and for the visibility GitHub reports now. */
function workflowCurrent(row: RepoRow, isPrivate: boolean): boolean {
  return (
    // The stored dependency hints come from the stored lockfile, and the check last ran on the stored head: neither
    // holds after a push that came while the part was off (null, from an older code, never matches)
    row.lastHintLockfileSha !== null &&
    row.lastHintLockfileSha === row.lastLockfileSha &&
    row.lastWorkflowSeenSha !== null &&
    row.lastWorkflowSeenSha === row.lastSyncedSha &&
    isCompleteScan(row.workflowScanStatus) &&
    row.workflowScanVersion === WORKFLOW_SCAN_VERSION &&
    row.workflowInputSha !== null &&
    row.private === isPrivate
  );
}

/** The workflow check ran under this version (complete or not), and its dependency hints are those of this lockfile. */
function workflowVersionSeen(row: RepoRow, lockfileSha: string): boolean {
  return (
    row.lastHintLockfileSha === lockfileSha &&
    (row.workflowScanVersion === WORKFLOW_SCAN_VERSION ||
      row.workflowIncompleteVersion === WORKFLOW_SCAN_VERSION)
  );
}

/** The lockfile outcome with the workflow part's, when the workflow part had something to check. */
async function withWorkflow(
  deps: SyncDeps,
  row: RepoRow,
  outcome: Outcome,
  read: NonNullable<LockfilePart['read']>,
  time: { stopAt: number; clock: () => number }
): Promise<Outcome> {
  const workflow = await checkWorkflows(deps, row, outcome, read, time);
  return workflow
    ? {
        ...outcome,
        workflow: {
          ...workflow,
          ...(outcome.advanceHintSha ? { advanceHintSha: true } : {}),
        },
      }
    : outcome;
}

/**
 * The workflow part (ADR-0028), after the lockfile part, in the time left of the sync's deadline. Undefined when there
 * is nothing to check on this run (the head was not read, or it did not change and the last check is current).
 */
async function checkWorkflows(
  deps: SyncDeps,
  row: RepoRow,
  lockfile: Outcome,
  read: NonNullable<LockfilePart['read']>,
  time: { stopAt: number; clock: () => number }
): Promise<WorkflowOutcome | undefined> {
  // No head (an empty repository, or a branch that went away between two calls): nothing is known, nothing is closed
  if (read.headSha === null || !read.tree) return undefined;
  const { headSha, tree } = read;
  const installationId = row.installation.githubInstallationId;
  try {
    return await withDeadline(Math.max(0, time.stopAt - time.clock()), signal =>
      readWorkflowsForSync({
        client: deps.client,
        token: read.token,
        repositoryId: row.githubRepositoryId,
        installationId,
        headSha,
        root: tree,
        rootTruncated: read.treeTruncated === true,
        isPrivate: read.repository.private,
        row,
        components: lockfile.components ?? null,
        stopAt: time.stopAt,
        clock: time.clock,
        now: deps.now,
        onError: error => deps.gate.record(installationId, error),
        signal,
      })
    );
  } catch (error) {
    if (!(error instanceof SyncDeadlineError)) throw error;
    // Out of time: as when the part stops for time before a request. The lockfile was parsed on this run, so its
    // dependency hints are written (the next run with the same lockfile does not parse it again)
    return {
      ...POSTPONED,
      ...dependencyHints({
        root: tree,
        components: lockfile.components ?? null,
      }),
    };
  }
}

async function readAndCheckLockfile(
  deps: SyncDeps,
  row: RepoRow,
  signal: AbortSignal,
  workflowOn: boolean
): Promise<LockfilePart> {
  const found: Found = {};
  const outcome = await lockfileOutcome(deps, row, signal, workflowOn, found);
  // The workflow part needs the head to be known: read (a commit) or known missing (an empty repository)
  if (!found.token || !found.repository || found.headSha === undefined)
    return { outcome };
  return {
    outcome,
    read: {
      token: found.token,
      repository: found.repository,
      headSha: found.headSha,
      ...(found.tree
        ? { tree: found.tree, treeTruncated: found.treeTruncated }
        : {}),
    },
  };
}

/** What `lockfileOutcome` read on its way, collected for `readAndCheckLockfile` only. */
interface Found {
  token?: string;
  repository?: NonNullable<Outcome['repository']>;
  /** undefined: not asked (the part ended before); null: the branch has no commit. */
  headSha?: string | null;
  tree?: RootTreeEntry[];
  treeTruncated?: boolean;
}

async function lockfileOutcome(
  deps: SyncDeps,
  row: RepoRow,
  signal: AbortSignal,
  workflowOn: boolean,
  read: Found
): Promise<Outcome> {
  const { client } = deps;
  const repositoryId = row.githubRepositoryId;
  const token = await client.createInstallationToken(
    await appJwt(deps),
    row.installation.githubInstallationId,
    { repositoryIds: [repositoryId], contents: true }
  );
  read.token = token;
  signal.throwIfAborted();

  const repository = await client.getRepository(token, repositoryId);
  read.repository = repository;
  signal.throwIfAborted();
  // What GitHub says now decides the branch (a rename of the default branch), and it must be one the contract takes
  if (!isSafeBranch(repository.defaultBranch))
    return settled(SYNC_STATUS.error, { repository });
  const ref = repository.defaultBranch;

  const headSha = await client.getBranchHead(token, repositoryId, ref);
  read.headSha = headSha;
  signal.throwIfAborted();
  // An empty repository has no lockfile: the columns say so (nothing unchecked)
  if (!headSha)
    return settled(SYNC_STATUS.noLockfile, {
      repository,
      columns: lockfileColumns([], null, { synced: [] }),
    });

  const synced = deps.syncedEcosystems ?? DEFAULT_SYNCED_ECOSYSTEMS;
  // The ecosystem of the project's head, read once and only when it is needed
  let headEcosystem: Promise<SelectOptions['headEcosystem']> | undefined;
  const headOf = () => (headEcosystem ??= headEcosystemOf(deps, row, ref));
  const previouslyOk =
    row.syncStatus === SYNC_STATUS.ok && row.lastLockfileSha !== null;
  const unchanged = (blobSha?: string, columns?: LockfileColumns): Outcome => ({
    status: SYNC_STATUS.ok,
    keepMark: false,
    headSha,
    blobSha,
    unchanged: true,
    repository,
    ...(columns ? { columns } : {}),
  });
  // The same head as the last time: nothing to read (the workflow check too, unless it has to run again). A row an
  // older code wrote (no checkedLockfile) is read once, and so is one whose lockfile's ecosystem is no longer synced, or
  // whose reasons are not those of the ecosystems synced now (in either direction: the same-lockfile skip below then
  // writes the columns again, with no blob read and no check)
  if (
    previouslyOk &&
    row.lastSyncedSha === headSha &&
    checkedStillSynced(row.checkedLockfile, synced) &&
    (!workflowOn || workflowCurrent(row, repository.private)) &&
    (await reasonsCurrent(row, synced, headOf)) &&
    (await touchHead(deps, row, ref))
  )
    return unchanged(row.lastLockfileSha ?? undefined);

  const tree = await client.getTree(token, repositoryId, headSha);
  read.tree = tree.tree;
  read.treeTruncated = tree.truncated;
  signal.throwIfAborted();
  if (tree.truncated)
    return settled(SYNC_STATUS.tooLarge, { headSha, repository });
  // The project's ecosystem decides which lockfile may be taken (one project, one ecosystem: ADR-0032 section 4); a
  // refusal is decided here, before a blob is fetched
  const select: SelectOptions = {
    synced,
    headEcosystem: await headOf(),
  };
  const finding = findLockfile(tree, select);
  if (finding.found !== 'file') {
    const columns = lockfileColumns(tree.tree, null, select);
    return finding.found === 'unsupported'
      ? unsupportedOutcome(tree.tree, { headSha, repository }, columns)
      : settled(SYNC_STATUS.noLockfile, {
          headSha,
          repository,
          components: [],
          columns,
        });
  }
  const { file, entry } = finding;
  if ((entry.size ?? 0) > MAX_LOCKFILE_BYTES)
    return settled(SYNC_STATUS.tooLarge, { headSha, repository });

  // The same lockfile as the last time: no check, but the head is still seen (the re-match reads recent heads only).
  // Read again once when the workflow check starts or its version changes: its dependency hints come from this parse.
  // The hints must also be those of this lockfile (lastHintLockfileSha): a push while the part was off moved the stored
  // lockfile sha on without making hints
  // A check that ended in `error` / `unsupported` writes those hints too and keeps its version in the incomplete
  // columns, so that version also counts (a repository whose check never completes does not parse again and again)
  // The same name too (a row an older code wrote has none, and is read once): the columns are written again, with the
  // limit of the last check carried over
  if (
    previouslyOk &&
    row.lastLockfileSha === entry.sha &&
    row.checkedLockfile === file.name &&
    !(workflowOn && !workflowVersionSeen(row, entry.sha)) &&
    (await touchHead(deps, row, ref))
  )
    return unchanged(
      entry.sha,
      lockfileColumns(tree.tree, file.name, {
        ...select,
        limited: readSyncDetails(row.syncDetails).includes(MATCH_LIMITED),
      })
    );

  const content = (
    await client.getBlob(token, repositoryId, entry.sha)
  ).toString('utf8');
  signal.throwIfAborted();
  const parsed = await parseLockfileIsolated(file.kind, content, { signal });
  if (parsed.ok === false) {
    switch (parsed.reason) {
      case 'thread-failed':
        // The thread did not run (the machine's doing, not the input's): an `error` that keeps the mark and is retried;
        // the caller logs it with the repository's id
        throw new LockfileParseError(parsed.reason);
      case 'timeout':
        // Too slow to read (a heavy lockfile, or a loaded machine): an `error` that clears the mark, so the 10-minute
        // pickup leaves it alone and it is tried again at the next push or the daily reconcile. A timeout is not a
        // statement about the format, so it is not `unsupported-lockfile`.
        logger.warn('GitHub App lockfile parse timed out', {
          metadata: {
            repositoryId: idString(row.githubRepositoryId),
            installationId: idString(row.installation.githubInstallationId),
            kind: 'lockfile-parse:timeout',
          },
        });
        return settled(SYNC_STATUS.error, { headSha, repository });
      default:
        // Read and not understood: nothing was checked, every known name is unchecked (this one included), and the
        // lockfile sha stays (it is out of the poll)
        return settled(SYNC_STATUS.unsupportedLockfile, {
          headSha,
          blobSha: entry.sha,
          repository,
          columns: lockfileColumns(tree.tree, file.name, {
            ...select,
            checked: false,
          }),
        });
    }
  }

  return checkOutcome(deps, row, {
    parsed,
    file,
    entry,
    tree: tree.tree,
    select,
    base: { headSha, repository },
    ref,
  });
}

interface CheckStep {
  parsed: Extract<ParsedLockfile, { ok: true }>;
  file: { name: string; kind: AppLockfileKind };
  entry: { sha: string };
  tree: ReadonlyArray<RootTreeEntry>;
  select: SelectOptions;
  base: { headSha: string; repository: NonNullable<Outcome['repository']> };
  ref: string;
}

/** The check of a parsed lockfile and the outcome it makes (the last part of `lockfileOutcome`). */
async function checkOutcome(
  deps: SyncDeps,
  row: RepoRow,
  step: CheckStep
): Promise<Outcome> {
  const { parsed, file, entry, tree, select, ref } = step;
  const { headSha, repository } = step.base;
  if (parsed.originsFailed)
    logger.warn('GitHub App could not work out where the packages come from', {
      metadata: {
        repositoryId: idString(row.githubRepositoryId),
        installationId: idString(row.installation.githubInstallationId),
        lockfileKind: file.kind,
      },
    });
  const request = CheckRequestSchema.safeParse({
    ref,
    commitSha: headSha,
    lockfileKind: file.kind,
    components: parsed.components,
    skipped: parsed.skipped,
    paths: parsed.paths,
    failOnVulnerable: false,
  });
  if (!request.success) {
    // More than the contract allows is `too-large`; anything else is a contract the lockfile does not fit
    const tooMany = request.error.issues.some(
      issue => issue.path[0] === 'components' && issue.code === 'too_big'
    );
    return settled(tooMany ? SYNC_STATUS.tooLarge : SYNC_STATUS.error, {
      headSha,
      repository,
    });
  }

  // A failure of the check (a timeout, findings not recorded) throws: the caller records an `error` that keeps the mark
  // and the previous lockfile sha, so the same lockfile is checked again
  let response: Pick<CheckResponse, 'limit'> | undefined;
  try {
    response = await deps.check(
      deps.db,
      {
        projectId: row.projectId,
        githubApp: {
          installationId: idString(row.installation.githubInstallationId),
          repositoryId: idString(row.githubRepositoryId),
        },
        now: deps.now(),
        ...(deps.staleAfterMs ? { staleAfterMs: deps.staleAfterMs } : {}),
      },
      request.data
    );
  } catch (error) {
    // The head moved to another ecosystem since it was read (a race with the pre-check above): the same result
    if (!(error instanceof EcosystemMismatchError)) throw error;
    return unsupportedOutcome(
      tree,
      { headSha, repository },
      lockfileColumns(tree, file.name, {
        ...select,
        checked: false,
        mismatch: true,
      })
    );
  }
  return {
    status: SYNC_STATUS.ok,
    keepMark: false,
    headSha,
    blobSha: entry.sha,
    repository,
    componentCount: parsed.components.length,
    ...hintsOfLockfile(file.kind, parsed.components, tree),
    columns: lockfileColumns(tree, file.name, {
      ...select,
      limited: response?.limit !== undefined && response.limit !== null,
    }),
  };
}

const MATCH_LIMITED = 'match-limited';

/**
 * What the dependency hints take from the lockfile that was checked. Only an npm lockfile's components are hints (a
 * Python or Rust package that has the name of an npm package says nothing about the npm one); never absent for it, the
 * hints are written from them (lastHintLockfileSha). Another lockfile makes `[]`, unless the root also has an npm
 * lockfile that this sync did not read: its hints are kept, and only their lockfile sha moves on (`advanceHintSha`),
 * or every sync would read this lockfile again.
 */
function hintsOfLockfile(
  kind: AppLockfileKind,
  components: Outcome['components'],
  tree: ReadonlyArray<RootTreeEntry>
): Pick<Outcome, 'components' | 'advanceHintSha'> {
  if (lockfileEcosystem(kind) === 'npm') return { components };
  return npmLockfileInRoot(tree)
    ? { advanceHintSha: true }
    : { components: [] };
}

/** An npm lockfile in the root, read or not (bun.lock is not read, another one may not have been taken). */
function npmLockfileInRoot(tree: ReadonlyArray<RootTreeEntry>): boolean {
  const names = new Set(knownRootNames(tree));
  return (
    hasUnreadNpmLockfile({ tree }) ||
    READABLE_LOCKFILES.some(
      file => file.ecosystem === 'npm' && names.has(file.name)
    )
  );
}

/** The reasons the row holds for the environment (not the limit) are those the synced ecosystems and the head give now. */
async function reasonsCurrent(
  row: RepoRow,
  synced: readonly string[],
  headOf: () => Promise<SelectOptions['headEcosystem']>
): Promise<boolean> {
  const checked = READABLE_LOCKFILES.find(f => f.name === row.checkedLockfile);
  // Both columns go through the fail-closed readers: null / undefined is empty, a value this code does not know never matches
  const unchecked = readUncheckedLockfiles(row.uncheckedLockfiles);
  if (unchecked.unknownCount > 0) return false;
  // With no readable name among the unchecked ones no reason can hold, whatever the head is: it is not read
  const readable = unchecked.names.some(name =>
    CHECKED_LOCKFILE_NAMES.has(name)
  );
  const expected: string[] = readable
    ? environmentReasons(
        unchecked.names,
        (await headOf()) ?? checked?.ecosystem,
        new Set(synced)
      )
    : [];
  const stored: string[] = readSyncDetails(row.syncDetails).filter(
    detail => detail !== MATCH_LIMITED
  );
  return (
    stored.length === expected.length &&
    expected.every(reason => stored.includes(reason))
  );
}

/** The ecosystem of the project's head on the ref: undefined without a head, 'unknown' for a kind this code does not know. */
async function headEcosystemOf(
  deps: SyncDeps,
  row: RepoRow,
  ref: string
): Promise<LockfileEcosystem | 'unknown' | undefined> {
  const head = await deps.db.projectRefHead.findUnique({
    where: { projectId_ref: { projectId: row.projectId as string, ref } },
    select: { snapshot: { select: { lockfileKind: true } } },
  });
  if (!head) return undefined;
  return lockfileEcosystem(head.snapshot.lockfileKind) ?? 'unknown';
}

/** The stored checked lockfile is a name the App reads, and its ecosystem is still synced (null never is). */
function checkedStillSynced(
  checked: string | null,
  synced: readonly string[]
): boolean {
  const file = READABLE_LOCKFILES.find(f => f.name === checked);
  return file !== undefined && synced.includes(file.ecosystem);
}

/**
 * Known lockfiles in the root and none read (not synced, of another ecosystem than the project's, read and not
 * understood, or refused): `unsupported-lockfile`, with the three columns. No lockfile sha, so the poll takes it like a
 * repository without a lockfile, unless the lockfile was read (that outcome is built where it is read).
 */
function unsupportedOutcome(
  tree: ReadonlyArray<RootTreeEntry>,
  base: Pick<Outcome, 'headSha' | 'repository'>,
  columns: LockfileColumns
): Outcome {
  // An npm lockfile that was not read (another tool's bun.lock, or one this sync did not take): the dependencies
  // are not known, so the hints stay as they were. Otherwise there is no npm dependency to hint at
  const unreadNpm = npmLockfileInRoot(tree);
  return settled(SYNC_STATUS.unsupportedLockfile, {
    ...base,
    ...(unreadNpm ? {} : { components: [] }),
    clearLockfile: true,
    columns,
  });
}

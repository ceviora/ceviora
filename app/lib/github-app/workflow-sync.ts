/**
 * The workflow part of a repository's sync (ADR-0028 sections 1, 2, 4): the `.github` listing, the files the plan picks,
 * the check in its thread, and the vendor evidence. Runs after the lockfile part, with the same token and root tree, and
 * never throws (but for an abort of the sync): a failure is a status of its own, so the lockfile's result is kept.
 *
 * Time: the part has its own end (`stopAt`). No request starts when less than one request and one check would still
 * fit; a run that stops for time is `partial` and keeps the mark (the only `partial` that is tried again soon).
 */
import { logger } from '@/app/lib/monitoring/logger';
import {
  GITHUB_TIMEOUT_MS,
  GithubApiError,
  type GithubClient,
  type RootTreeEntry,
} from './client';
import { idString } from './deps';
import { errorKind, isTransient } from './error-kind';
import { WORKFLOW_SCAN_STATUS } from './sync-status';
import { directDependencies, vendorEvidence } from './workflow-hints';
import {
  githubEntryOf,
  hasYarnrcYml,
  planWorkflowFiles,
  scanWorkflowsIsolated,
  WORKFLOW_SCAN_TIMEOUT_MS,
  WORKFLOW_SCAN_VERSION,
  workflowInputSha,
  type GithubListing,
  type PlannedFile,
  type ScanOptions,
  type WorkflowScanResult,
} from './workflow-scan';
import { isCompleteScan, type WorkflowOutcome } from './workflow-store';

/** What must still fit before a request starts: the request's own timeout and the check's. */
export const WORKFLOW_TIME_RESERVE_MS =
  GITHUB_TIMEOUT_MS + WORKFLOW_SCAN_TIMEOUT_MS;

/**
 * How long an incomplete check (partial, unsupported, error) of the same input under the same version is not read
 * again (ADR-0028 section 4). A failure that the input does not decide (a file or listing gone or refused, a check that
 * took too long) is read again at the next start, and skipped only after two in a row; one the input decides (a limit,
 * a file over its cap, a rule's failure) is skipped from the first. The delay of the next read is at most the 20 hours
 * and the wait to the next start (under 44 hours; the daily reconcile reads it again at the latest on its second run).
 */
export const INCOMPLETE_SKIP_MS = 20 * 60 * 60 * 1000;

export interface WorkflowSyncInput {
  client: Pick<GithubClient, 'getGithubTree' | 'getWorkflowBlob'>;
  token: string;
  repositoryId: bigint;
  installationId: bigint;
  headSha: string;
  root: ReadonlyArray<RootTreeEntry>;
  /** GitHub cut the root tree: what it does not show is not known (`.github`, a root action, `.yarnrc.yml`). */
  rootTruncated: boolean;
  isPrivate: boolean;
  row: {
    workflowInputSha: string | null;
    workflowScanVersion: string | null;
    workflowScanStatus: string;
    /** The input, the version and the time of the last incomplete check (null when it was not one). */
    workflowIncompleteInputSha?: string | null;
    workflowIncompleteVersion?: string | null;
    workflowIncompleteAt?: Date | null;
  };
  /**
   * The time the store writes with this run; the age of the last incomplete check is judged on it. The sync passes it
   * (`readWorkflowsForSync` requires it); a direct `readWorkflows` without it measures on `clock`.
   */
  now?: () => Date;
  /** The lockfile's components when it was parsed on this run, [] when the repository has none, null when not known. */
  components: ReadonlyArray<{ name: string; direct?: boolean }> | null;
  /** The part's end, on `clock`. */
  stopAt: number;
  clock: () => number;
  /** Told of a failure (the sync's rate-limit gate learns of a limit GitHub reported). */
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
  scan?: ScanOptions;
}

/** The outcome of a repository without workflows (and of an empty one): every finding closes. */
export function noWorkflowsOutcome(
  rest: Partial<WorkflowOutcome> = {}
): WorkflowOutcome {
  return {
    status: WORKFLOW_SCAN_STATUS.noWorkflows,
    keepMark: false,
    scan: { checked: new Set(), listed: new Set(), findings: [] },
    ...rest,
  };
}

/**
 * Out of time before anything was read: the status is `partial` (so the pickup waits as for any partial run) and the
 * mark stays; nothing is opened or closed, and the version is not written (the stored input stays, see `keepsInput`).
 */
export const POSTPONED: WorkflowOutcome = Object.freeze({
  status: WORKFLOW_SCAN_STATUS.partial,
  keepMark: true,
});

export async function readWorkflows(
  input: WorkflowSyncInput
): Promise<WorkflowOutcome> {
  return (await readClassified(input)).outcome;
}

/**
 * The outcome, and whether a failure is decided by the input alone (`byInput`): a check that ended `invalid` (a rule's
 * failure) and a response that cannot be read (JSON or schema, no status). A status GitHub answered with (a 408, a 400,
 * a 422) can be a passing condition, so it is not.
 */
async function readClassified(
  input: WorkflowSyncInput
): Promise<{ outcome: WorkflowOutcome; byInput: boolean }> {
  try {
    const outcome = await read(input);
    return {
      outcome,
      byInput: outcome.status === WORKFLOW_SCAN_STATUS.unsupported,
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    input.onError?.(error);
    const unsupported =
      error instanceof GithubApiError && error.kind === 'bad-response';
    logger.warn('GitHub App workflow check failed', {
      metadata: {
        repositoryId: idString(input.repositoryId),
        installationId: idString(input.installationId),
        kind: errorKind(error),
      },
    });
    return {
      outcome: {
        status: unsupported
          ? WORKFLOW_SCAN_STATUS.unsupported
          : WORKFLOW_SCAN_STATUS.error,
        keepMark: !unsupported && isTransient(error),
      },
      byInput: unsupported && error.status === undefined,
    };
  }
}

/**
 * `readWorkflows` for the sync: a check that failed (`error`, `unsupported`) and is not tried again soon also carries
 * its input, for the skip of the next read. `readWorkflows` itself returns the failure as it is.
 */
export async function readWorkflowsForSync(
  input: WorkflowSyncInput & { now: () => Date }
): Promise<WorkflowOutcome> {
  const { outcome, byInput } = await readClassified(input);
  return withIncompleteInput(input, outcome, byInput);
}

const hasTime = (input: WorkflowSyncInput) =>
  input.stopAt - input.clock() >= WORKFLOW_TIME_RESERVE_MS;

function inputShaOf(input: WorkflowSyncInput): string {
  return workflowInputSha({
    githubTreeSha: githubEntryOf(input.root)?.sha ?? null,
    root: input.root,
    isPrivate: input.isPrivate,
  });
}

/** The input of an incomplete check, to be stored; not for a root tree GitHub cut (what it hides is not known). */
function incompleteKey(
  input: Pick<WorkflowSyncInput, 'rootTruncated'>,
  inputSha: string,
  reproducible: boolean
): Pick<WorkflowOutcome, 'incompleteInputSha' | 'incompleteReproducible'> {
  if (input.rootTruncated) return {};
  return {
    incompleteInputSha: inputSha,
    ...(reproducible ? { incompleteReproducible: true } : {}),
  };
}

/**
 * The dependency hints of a run that parsed the lockfile (none when it did not: the stored ones stay). A later run with
 * the same lockfile skips the parse, so every outcome that is not `unchanged` carries them, whatever it ended with.
 */
export function dependencyHints(
  input: Pick<WorkflowSyncInput, 'root' | 'components'>
): Pick<WorkflowOutcome, 'hints'> {
  return input.components !== null
    ? { hints: hintsOf(input, 'dependencies', []) }
    : {};
}

/**
 * Every outcome that is not `unchanged` and has no hints of its own (a failure, a run postponed for time) carries the
 * dependency hints. The failed outcomes also carry the input here (a failure of the check is not a result of the
 * rules): a failure that the input decides (`byInput`) is reproducible; the other errors are not (two in a row). A
 * failure that keeps the mark, and a read that was not made (`unchanged`), carry no input.
 */
function withIncompleteInput(
  input: WorkflowSyncInput,
  outcome: WorkflowOutcome,
  byInput: boolean
): WorkflowOutcome {
  if (outcome.unchanged) return outcome;
  const withHints = outcome.hints
    ? outcome
    : { ...outcome, ...dependencyHints(input) };
  const failed =
    outcome.status === WORKFLOW_SCAN_STATUS.unsupported ||
    outcome.status === WORKFLOW_SCAN_STATUS.error;
  if (!failed || outcome.keepMark) return withHints;
  return {
    ...withHints,
    ...incompleteKey(input, inputShaOf(input), byInput),
  };
}

/**
 * The last check was incomplete for this very input, under this version, less than `INCOMPLETE_SKIP_MS` ago: reading
 * `.github` again would give the same incomplete result.
 */
function incompleteIsCurrent(
  input: WorkflowSyncInput,
  inputSha: string
): boolean {
  const { row } = input;
  const status = row.workflowScanStatus;
  const at = row.workflowIncompleteAt;
  if (input.rootTruncated || !at) return false;
  if (
    status !== WORKFLOW_SCAN_STATUS.partial &&
    status !== WORKFLOW_SCAN_STATUS.unsupported &&
    status !== WORKFLOW_SCAN_STATUS.error
  )
    return false;
  const age =
    (input.now ? input.now().getTime() : input.clock()) - at.getTime();
  return (
    row.workflowIncompleteInputSha === inputSha &&
    row.workflowIncompleteVersion === WORKFLOW_SCAN_VERSION &&
    age >= 0 &&
    age < INCOMPLETE_SKIP_MS
  );
}

/** Nothing was read again: the status stays; the lockfile may have changed, and its dependencies are the only hints that can. */
function unchangedOutcome(input: WorkflowSyncInput): WorkflowOutcome {
  return {
    status: input.row.workflowScanStatus as WorkflowOutcome['status'],
    keepMark: false,
    unchanged: true,
    ...dependencyHints(input),
  };
}

async function read(input: WorkflowSyncInput): Promise<WorkflowOutcome> {
  const githubEntry = githubEntryOf(input.root);
  const inputSha = inputShaOf(input);
  // Nothing the rules see has changed, under the same version: no listing, no file, no check. The lockfile may have
  // changed: its dependencies are the only hints that can
  if (
    !input.rootTruncated &&
    input.row.workflowInputSha === inputSha &&
    input.row.workflowScanVersion === WORKFLOW_SCAN_VERSION &&
    isCompleteScan(input.row.workflowScanStatus)
  )
    return unchangedOutcome(input);

  // The same input was checked incompletely a short time ago: the same result again, and the time of that check stays
  if (incompleteIsCurrent(input, inputSha)) return unchangedOutcome(input);

  if (!hasTime(input)) return POSTPONED;
  const listing = await listGithub(input, githubEntry);
  const github: GithubListing | null =
    listing && input.rootTruncated ? { ...listing, truncated: true } : listing;
  const plan = planWorkflowFiles(input.root, github);
  if (
    plan.files.length === 0 &&
    !plan.partial &&
    !input.rootTruncated &&
    plan.listed?.size === 0
  )
    return noWorkflowsOutcome({
      inputSha,
      headSha: input.headSha,
      hints: hintsOf(input, 'all', [], github),
    });

  const fetched = await fetchPlannedFiles(input, plan.files);
  const result =
    fetched.files.length === 0 && fetched.cut
      ? null
      : await scanWorkflowsIsolated(
          fetched.files,
          {
            isPrivate: input.isPrivate,
            hasYarnrcYml: hasYarnrcYml(input.root),
          },
          { ...input.scan, signal: input.signal }
        );
  if (result === null) return POSTPONED;
  return outcomeOf(input, {
    inputSha,
    github,
    listed: plan.listed,
    partial: plan.partial || fetched.partial || input.rootTruncated,
    cut: fetched.cut,
    gone: fetched.gone,
    result,
  });
}

/** The `.github` listing: an empty one without a `.github` directory, null when it is over its byte cap. */
async function listGithub(
  input: WorkflowSyncInput,
  entry: RootTreeEntry | null
): Promise<GithubListing | null> {
  if (!entry) return { truncated: false, tree: [] };
  try {
    return await input.client.getGithubTree(
      input.token,
      input.repositoryId,
      entry
    );
  } catch (error) {
    // A listing over its byte cap is read as far as it goes: nothing of `.github`, the root action still
    if (error instanceof GithubApiError && error.kind === 'too-large')
      return null;
    throw error;
  } finally {
    input.signal?.throwIfAborted();
  }
}

/** The planned files' texts. A file gone or over its cap is left out (`partial`, and `gone` for the first); out of time stops (`cut`). */
export async function fetchPlannedFiles(
  input: Pick<
    WorkflowSyncInput,
    'client' | 'token' | 'repositoryId' | 'stopAt' | 'clock' | 'signal'
  >,
  planned: ReadonlyArray<PlannedFile>
) {
  const files: Array<PlannedFile & { text: string }> = [];
  let partial = false;
  let gone = false;
  let cut = false;
  for (const file of planned) {
    if (input.stopAt - input.clock() < WORKFLOW_TIME_RESERVE_MS) {
      cut = true;
      break;
    }
    try {
      const text = (
        await input.client.getWorkflowBlob(
          input.token,
          input.repositoryId,
          file.sha
        )
      ).toString('utf8');
      files.push({ ...file, text });
    } catch (error) {
      // A transient failure fails the whole check (and is retried after the pause)
      if (!(
        error instanceof GithubApiError &&
        (error.kind === 'too-large' || error.kind === 'not-found')
      ))
        throw error;
      partial = true;
      // a file that is gone is not a property of the input (a read of the same tree may find it); one over its cap is
      gone ||= error.kind === 'not-found';
    }
    input.signal?.throwIfAborted();
  }
  return { files, partial, cut, gone };
}

function hintsOf(
  input: Pick<WorkflowSyncInput, 'root' | 'components'>,
  scope: NonNullable<WorkflowOutcome['hints']>['scope'],
  uses: string[],
  github: GithubListing | null = null
): NonNullable<WorkflowOutcome['hints']> {
  return {
    bySlug: vendorEvidence({
      root: input.root,
      github,
      dependencies: input.components
        ? directDependencies(input.components)
        : null,
      uses,
      onlyDependencies: scope === 'dependencies',
    }),
    scope,
    keepDependencies: input.components === null,
  };
}

/** The outcome of a check that ended without a result (ADR-0028 section 4). */
function failedOutcome(
  input: WorkflowSyncInput,
  result: Extract<WorkflowScanResult, { ok: false }>
): WorkflowOutcome {
  logger.warn('GitHub App workflow check ended without a result', {
    metadata: {
      repositoryId: idString(input.repositoryId),
      reason: result.reason,
      detail: result.detail,
    },
  });
  // A thread that did not run is retried; a timeout or an input the thread could not handle waits for the next push
  return result.reason === 'invalid'
    ? { status: WORKFLOW_SCAN_STATUS.unsupported, keepMark: false }
    : {
        status: WORKFLOW_SCAN_STATUS.error,
        keepMark: result.reason === 'thread-failed',
      };
}

/** The result of a check to the outcome that is written (ADR-0028 section 4). */
export function outcomeOf(
  input: WorkflowSyncInput,
  run: {
    inputSha: string;
    github: GithubListing | null;
    listed: ReadonlySet<string> | null;
    partial: boolean;
    cut: boolean;
    /** A file was gone (not found): the run does not follow from the input alone. */
    gone?: boolean;
    result: WorkflowScanResult;
  }
): WorkflowOutcome {
  const { result } = run;
  if (result.ok === false) return failedOutcome(input, result);
  const partial = run.partial || run.cut || result.failedFiles;
  return {
    status: partial ? WORKFLOW_SCAN_STATUS.partial : WORKFLOW_SCAN_STATUS.ok,
    // only a run cut by time is tried again soon (ADR-0028 section 4)
    keepMark: run.cut,
    // a partial run passes the input too (the store judges the baseline by it, and stores it only with a complete check);
    // one whose listing was not read does not
    ...(partial && run.listed === null ? {} : { inputSha: run.inputSha }),
    // the input of an incomplete check, for the store's skip of the next read (also when the listing was not read:
    // that is a limit of the input); a file that was gone is not the input's doing (two in a row)
    ...(partial ? incompleteKey(input, run.inputSha, !run.gone) : {}),
    headSha: input.headSha,
    // the version the findings were made with, also for a partial run (not for one cut by time)
    writeVersion: !run.cut,
    scan: scanOf(run, result, partial),
    hints: hintsOf(input, partial ? 'add' : 'all', result.uses, run.github),
  };
}

function scanOf(
  run: { listed: ReadonlySet<string> | null },
  result: Extract<WorkflowScanResult, { ok: true }>,
  partial: boolean
): NonNullable<WorkflowOutcome['scan']> {
  return {
    checked: result.checked,
    listed: run.listed,
    findings: result.findings,
    // a workflow that others call is judged with its callers' triggers (and one that calls a file of this repository by its
    // full form depends on that file): a run that did not read every file (a limit, a cut, a failed or missing file)
    // neither closes its findings nor lowers their severity
    ...(partial ? { dependent: result.callable } : {}),
  };
}

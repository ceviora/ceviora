/**
 * Whether Ceviora is really looking at a project (ADR-0023 section 5, ADR-0026 section 4). A project with no finding is
 * "nothing to do" only when its dependencies were read and are still re-matched: a project whose sync stopped, whose
 * lockfile could not be read or that was never checked has no finding either. The screens read this and never turn a
 * missing check into an all-clear.
 *
 * Pure, and free of Prisma and of server modules: client components import it.
 */
import { SYNC_STATUS } from '@/app/lib/github-app/sync-status';

const COVERAGE_STATES = [
  /** The last check read the dependencies, and new advisories are still matched against them */
  'checked',
  /** Checked, but not everything: a lockfile the App does not check, or a match that stopped at its limit */
  'partial',
  /** Checked, but the re-match is off in this environment: advisories published later are not matched */
  'unmatched',
  /** Checked, but the mirror of the advisories is old or was never filled: what was published since is not known */
  'outdated',
  /** No check is on record */
  'never',
  /** Connected (again) and not synced yet; what is on record is from before */
  'waiting',
  /** The last check is older than the re-match window: new advisories are not matched any more */
  'stale',
  /** The GitHub sync stopped: turned off, the App was suspended or removed */
  'stopped',
  /** The last sync could not read a lockfile (none, not supported, too large, no access, an error) */
  'unread',
] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

const STOP_REASONS = [
  /** The App was uninstalled on GitHub */
  'removed',
  /** The App was suspended on GitHub */
  'suspended',
  /** The repository left the App's selection, or GitHub cannot find it any more */
  'dropped',
  /** Switched off in Ceviora */
  'off',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export interface StoppedSync {
  reason: StopReason;
  /** From this time (ISO) the project is deleted if nothing is done; null when it stays */
  deletesAfter: string | null;
}

export interface ProjectCoverage {
  state: CoverageState;
  /** The last time a check read the dependencies (ISO), whatever the state; null when none is on record */
  checkedAt: string | null;
  /** The CI settings were checked completely by the workflow check. False: a count of 0 says nothing */
  workflowChecked: boolean;
  /** Why the sync stopped, only with `stopped`; absent in an answer of an older server */
  stopped?: StoppedSync;
}

export interface CoverageInput {
  /** The repository of the GitHub App; null for a project that is checked from CI */
  repository: {
    enabled: boolean;
    syncStatus: string;
    installationActive: boolean;
    /** The last sync left something unchecked, or cannot say that it did not (coverage-read.ts) */
    partial: boolean;
    workflowChecked: boolean;
    stopped?: StoppedSync | undefined;
  } | null;
  checkedAt: Date | null;
  /** The re-match of new advisories runs in this environment */
  rematchOn: boolean;
  /** The advisories of every ecosystem the project has were synced within the limit of the CI check */
  advisoriesFresh: boolean;
}

export function coverageOf(
  input: CoverageInput,
  now: Date,
  windowMs: number
): ProjectCoverage {
  const { repository: repo, checkedAt } = input;
  const state = (): CoverageState => {
    if (repo && (!repo.enabled || !repo.installationActive)) return 'stopped';
    if (repo && repo.syncStatus !== SYNC_STATUS.ok)
      return repo.syncStatus !== SYNC_STATUS.pending
        ? 'unread'
        : checkedAt
          ? 'waiting'
          : 'never';
    if (!checkedAt) return 'never';
    if (now.getTime() - checkedAt.getTime() > windowMs) return 'stale';
    if (!input.rematchOn) return 'unmatched';
    if (!input.advisoriesFresh) return 'outdated';
    return repo?.partial ? 'partial' : 'checked';
  };
  const current = state();
  return {
    state: current,
    checkedAt: checkedAt?.toISOString() ?? null,
    workflowChecked: repo?.workflowChecked ?? false,
    ...(current === 'stopped' && repo?.stopped
      ? { stopped: repo.stopped }
      : {}),
  };
}

const isoOrNull = (v: unknown): string | null =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null;

/** A reason this code does not know is dropped: the screen then says only that the sync stopped. */
function readStopped(raw: unknown): StoppedSync | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  const reason = STOP_REASONS.find(r => r === v['reason']);
  return reason && { reason, deletesAfter: isoOrNull(v['deletesAfter']) };
}

/**
 * The coverage of an API answer. Undefined when it is absent (an older server): the screens then say what they said
 * before. A value of an unexpected shape reads as `never` (fail-closed), not as checked.
 */
export function readCoverage(raw: unknown): ProjectCoverage | undefined {
  if (raw === undefined) return undefined;
  const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<
    string,
    unknown
  >;
  const state = COVERAGE_STATES.find(s => s === v['state']) ?? 'never';
  const stopped = state === 'stopped' ? readStopped(v['stopped']) : undefined;
  return {
    state,
    checkedAt: isoOrNull(v['checkedAt']),
    workflowChecked: v['workflowChecked'] === true,
    ...(stopped ? { stopped } : {}),
  };
}

/** True when a count of 0 dependency findings may be read as "none known". */
export const isCovered = (c: ProjectCoverage | undefined): boolean =>
  c === undefined || c.state === 'checked';

/**
 * Types and pure rules of the GitHub connection screen. The wire shapes come from app/lib/github/connections.ts (the
 * types only: dates are ISO strings, GitHub's ids are strings), so a field the server adds or renames is a type error
 * here. The sync status codes come from app/lib/github-app/sync-status.ts, the one place that defines them (the
 * import boundary allows that module and no other of github-app).
 */
import type {
  ConnectionView,
  RepositoryView,
} from '@/app/lib/github/connections';
import type { InstallResultCode } from '@/app/lib/github/install';
import {
  CHECKED_LOCKFILE_NAMES,
  KNOWN_LOCKFILE_NAMES,
} from '@/app/lib/github/known-lockfiles';
import { SYNC_DETAIL_VALUES } from '@/app/lib/github/lockfile-detail';
import {
  InstallationStateSchema,
  SyncStatusSchema,
  readWorkflowScanStatus,
  type SyncStatus as KnownSyncStatus,
  type WorkflowScanStatus,
} from '@/app/lib/github-app/sync-status';
import { isObject, type Wire } from '../../_shared/http';
import type { TeamRole } from '../../_shared/team';

export const RESULT_PARAM = 'github_install';

/**
 * What Ceviora can show after `?github_install=`; an unknown value is ignored (nothing from the URL is displayed).
 * `satisfies` + the check below: a code the callback can send that this list lacks is a type error.
 */
export const RESULT_CODES = [
  'connected',
  'already-connected',
  'approval-requested',
  'invalid-request',
  'state-invalid',
  'forbidden',
  'not-authorized',
  'installation-not-found',
  'multiple-installations',
  'cancelled',
  'github-unavailable',
  'session-expired',
] as const satisfies readonly InstallResultCode[];
export type ResultCode = (typeof RESULT_CODES)[number];
const _everyCodeIsShown: Exclude<InstallResultCode, ResultCode> extends never
  ? true
  : never = true;
void _everyCodeIsShown;

export const parseResultCode = (value: unknown): ResultCode | null =>
  RESULT_CODES.find(code => code === value) ?? null;

export type ResultKind = 'success' | 'info' | 'failure';
export const resultKind = (code: ResultCode): ResultKind =>
  code === 'connected'
    ? 'success'
    : code === 'already-connected' ||
        code === 'approval-requested' ||
        code === 'cancelled'
      ? 'info'
      : 'failure';

/** The states of github_repositories.syncStatus, plus `unknown` for anything else (never shown as fine). */
export const SYNC_STATUSES = SyncStatusSchema.options;
export type SyncStatus = KnownSyncStatus | 'unknown';

export const readSyncStatus = (value: unknown): SyncStatus =>
  SYNC_STATUSES.find(s => s === value) ?? 'unknown';

export { readWorkflowScanStatus };

/** ok and no-workflows are complete checks; the others are not "no problem" (neutral: not done; warning: partial). */
export const workflowStatusTone = (status: WorkflowScanStatus): StatusTone =>
  status === 'ok' || status === 'no-workflows'
    ? 'ok'
    : status === 'pending'
      ? 'neutral'
      : status === 'partial'
        ? 'warning'
        : 'danger';

/** neutral: not done yet; ok: matched; warning: nothing matched, nothing wrong with Ceviora; danger: could not read */
export type StatusTone = 'neutral' | 'ok' | 'warning' | 'danger';
export const statusTone = (status: SyncStatus): StatusTone =>
  status === 'ok'
    ? 'ok'
    : status === 'pending'
      ? 'neutral'
      : status === 'no-lockfile' ||
          status === 'unsupported-lockfile' ||
          status === 'too-large'
        ? 'warning'
        : 'danger';

export type RepositoryItem = Wire<RepositoryView>;
export type LockfileDetailItem = RepositoryItem['lockfile'];
export type ConnectionItem = Wire<ConnectionView>;
export type { TeamRole };

/** Ceviora makes projects of at most this many enabled repositories per installation (ADR-0026 §2). */
export const REPOSITORY_PROJECT_LIMIT = 50;
export const REPOSITORY_PAGE = 50;
/** The API lists at most this many repositories per installation (connections.ts `REPOSITORY_LIMIT`). */
export const REPOSITORY_LISTED_MAX = 500;
/** A list of repositories that has been waited for longer than this is "taking long" (the worker picks up each minute). */
export const LIST_SLOW_MS = 10 * 60 * 1000;

const isStr = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const obj = (v: unknown): Record<string, unknown> | null =>
  isObject(v) ? v : null;

/** Nothing is known about the lockfiles of this row: the screen says nothing about them (never "none"). */
const LOCKFILE_NOT_KNOWN: LockfileDetailItem = {
  checked: null,
  checkedUnknown: false,
  unchecked: [],
  uncheckedKnown: false,
  unknownCount: 0,
  reasons: [],
};

/**
 * Reads the lockfile detail of a repository again with the same tables and closed sets as the server: a name outside
 * the table is dropped and counted (never shown), a reason outside the set is `unknown`, a missing or malformed field
 * is "not known". It never fails the list.
 */
export function readLockfileDetailItem(raw: unknown): LockfileDetailItem {
  const l = obj(raw);
  if (!l || !isBool(l['uncheckedKnown'])) return LOCKFILE_NOT_KNOWN;
  const uncheckedRaw = Array.isArray(l['unchecked']) ? l['unchecked'] : [];
  const unchecked: string[] = [];
  let unknownCount =
    typeof l['unknownCount'] === 'number' &&
    Number.isInteger(l['unknownCount']) &&
    l['unknownCount'] > 0
      ? l['unknownCount']
      : 0;
  for (const name of uncheckedRaw) {
    if (isStr(name) && KNOWN_LOCKFILE_NAMES.has(name)) {
      if (!unchecked.includes(name)) unchecked.push(name);
    } else unknownCount += 1;
  }
  if (!Array.isArray(l['unchecked']) && l['unchecked'] !== undefined)
    unknownCount += 1;
  const reasonsRaw = Array.isArray(l['reasons']) ? l['reasons'] : ['unknown'];
  const reasons: LockfileDetailItem['reasons'] = [];
  for (const reason of reasonsRaw) {
    const read = SYNC_DETAIL_VALUES.find(v => v === reason) ?? 'unknown';
    if (!reasons.includes(read)) reasons.push(read);
  }
  const checked = l['checked'];
  const checkedKnown = isStr(checked) && CHECKED_LOCKFILE_NAMES.has(checked);
  return {
    checked: checkedKnown ? checked : null,
    checkedUnknown:
      l['checkedUnknown'] === true ||
      (checked !== null && checked !== undefined && !checkedKnown),
    unchecked: l['uncheckedKnown'] ? unchecked : [],
    uncheckedKnown: l['uncheckedKnown'],
    unknownCount: l['uncheckedKnown'] ? unknownCount : 0,
    reasons,
  };
}

function readRepository(raw: unknown): RepositoryItem | null {
  const r = obj(raw);
  if (
    !r ||
    !isStr(r['id']) ||
    !isStr(r['githubRepositoryId']) ||
    !isStr(r['fullName']) ||
    !isBool(r['private']) ||
    !isStr(r['defaultBranch']) ||
    !isBool(r['enabled']) ||
    !isStr(r['syncStatus']) ||
    !isBool(r['syncPending']) ||
    !isBool(r['projectDeleted'])
  )
    return null;
  return {
    id: r['id'],
    githubRepositoryId: r['githubRepositoryId'],
    fullName: r['fullName'],
    private: r['private'],
    defaultBranch: r['defaultBranch'],
    enabled: r['enabled'],
    syncStatus: r['syncStatus'],
    lastSyncedAt: isStr(r['lastSyncedAt']) ? r['lastSyncedAt'] : null,
    projectId: isStr(r['projectId']) ? r['projectId'] : null,
    syncPending: r['syncPending'],
    projectDeleted: r['projectDeleted'],
    workflowScanStatus: readWorkflowScanStatus(r['workflowScanStatus']),
    lockfile: readLockfileDetailItem(r['lockfile']),
  };
}

const ROLES: readonly string[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

/** Reads the answer of GET /api/github/installations; a row of an unexpected shape makes the whole answer an error. */
export function readConnections(body: unknown): ConnectionItem[] | undefined {
  const list = obj(body)?.['installations'];
  if (!Array.isArray(list)) return undefined;
  const out: ConnectionItem[] = [];
  for (const raw of list) {
    const c = obj(raw);
    if (
      !c ||
      !isStr(c['id']) ||
      !isStr(c['githubInstallationId']) ||
      !isStr(c['teamId']) ||
      !isStr(c['accountLogin']) ||
      !isStr(c['accountType']) ||
      !isStr(c['repositorySelection']) ||
      !isBool(c['repositoriesSyncPending']) ||
      !isStr(c['role']) ||
      !ROLES.includes(c['role']) ||
      !Array.isArray(c['repositories'])
    )
      return undefined;
    const parsedState = InstallationStateSchema.safeParse(c['state']);
    if (!parsedState.success) return undefined;
    const state = parsedState.data;
    const repositories: RepositoryItem[] = [];
    for (const rawRepo of c['repositories']) {
      const repo = readRepository(rawRepo);
      if (!repo) return undefined;
      repositories.push(repo);
    }
    out.push({
      id: c['id'],
      githubInstallationId: c['githubInstallationId'],
      teamId: c['teamId'],
      accountLogin: c['accountLogin'],
      accountType: c['accountType'],
      repositorySelection: c['repositorySelection'],
      state,
      repositoriesSyncPending: c['repositoriesSyncPending'],
      repositoriesSyncRequestedAt: isStr(c['repositoriesSyncRequestedAt'])
        ? c['repositoriesSyncRequestedAt']
        : null,
      role: c['role'] as TeamRole,
      workflowScanEnabledAt: isStr(c['workflowScanEnabledAt'])
        ? c['workflowScanEnabledAt']
        : null,
      workflowScanAvailable: c['workflowScanAvailable'] === true,
      repositories,
    });
  }
  return out;
}

/** Whether anything is waiting for the worker (the screen refreshes itself for a while when so). */
export const hasPendingWork = (items: ConnectionItem[]): boolean =>
  items.some(
    c =>
      c.state === 'active' &&
      (c.repositoriesSyncPending ||
        c.repositories.some(r => r.enabled && r.syncPending))
  );

/** The enabled repositories of an installation; at the limit, the worker makes no more projects (same expression). */
export const enabledCount = (c: ConnectionItem): number =>
  c.repositories.filter(r => r.enabled).length;
export const atProjectLimit = (c: ConnectionItem): boolean =>
  enabledCount(c) >= REPOSITORY_PROJECT_LIMIT;

/** The list of repositories has been asked for and not answered for a long time. */
export function listIsSlow(c: ConnectionItem, now: Date): boolean {
  if (!c.repositoriesSyncPending || !c.repositoriesSyncRequestedAt)
    return false;
  const asked = Date.parse(c.repositoriesSyncRequestedAt);
  return Number.isFinite(asked) && now.getTime() - asked > LIST_SLOW_MS;
}

/** What the switch of a repository does: not offered, offered, or offered but off-limits (and why). */
export type RepositorySwitch =
  | { kind: 'none' }
  | { kind: 'enabled' }
  | { kind: 'blocked'; reason: 'project-deleted' };

export function repositorySwitch(
  repo: RepositoryItem,
  installationRemoved: boolean
): RepositorySwitch {
  // Nothing is synced for a removed installation: there is no switch to offer
  if (installationRemoved) return { kind: 'none' };
  if (!repo.enabled && repo.projectDeleted)
    return { kind: 'blocked', reason: 'project-deleted' };
  return { kind: 'enabled' };
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NUMERIC_ID = /^\d{1,18}$/;

/** GitHub's page of the installation (change the selection of repositories), or null when the values look wrong. */
export function manageUrl(c: ConnectionItem): string | null {
  if (!NUMERIC_ID.test(c.githubInstallationId) || !LOGIN.test(c.accountLogin))
    return null;
  return c.accountType === 'Organization'
    ? `https://github.com/organizations/${c.accountLogin}/settings/installations/${c.githubInstallationId}`
    : c.accountType === 'User'
      ? `https://github.com/settings/installations/${c.githubInstallationId}`
      : null;
}

/**
 * The only places the browser is sent to after "Connect GitHub": the App's own install page on github.com, or (for an
 * account that already has the App) GitHub's user authorization page.
 */
export const isGithubInstallUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === '' &&
      (/^\/apps\/[A-Za-z0-9-]+\/installations\/new$/.test(url.pathname) ||
        url.pathname === '/login/oauth/authorize')
    );
  } catch {
    return false;
  }
};

/** In UTC, so the same instant reads the same on every machine. */
export const UTC = { timeZone: 'UTC' } as const;

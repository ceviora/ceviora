'use client';

import { useId, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import {
  ArrowPathIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  MinusCircleIcon,
  XCircleIcon,
} from '@heroicons/react/16/solid';
import { useRestoreFocus } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { BTN, BTN_PRIMARY, PANEL } from '../../_shared/ui';
import { isManager } from '../../_shared/team';
import { formatDateTime } from '@/app/lib/i18n/format';
import {
  REPOSITORY_LISTED_MAX,
  REPOSITORY_PAGE,
  REPOSITORY_PROJECT_LIMIT,
  UTC,
  atProjectLimit,
  listIsSlow,
  manageUrl,
  repositorySwitch,
  readLockfileDetailItem,
  readSyncStatus,
  readWorkflowScanStatus,
  statusTone,
  workflowStatusTone,
  type ConnectionItem,
  type RepositoryItem,
  type StatusTone,
  type SyncStatus,
} from './model';

const LINK =
  'inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2';
const BADGE =
  'inline-flex items-center gap-1 rounded-full border border-line-strong px-2 py-0.5 text-xs font-medium text-fg';

const TONE_ICON: Record<StatusTone, typeof CheckCircleIcon> = {
  ok: CheckCircleIcon,
  neutral: ClockIcon,
  warning: ExclamationTriangleIcon,
  danger: XCircleIcon,
};
const TONE_COLOR: Record<StatusTone, string> = {
  ok: 'text-success',
  neutral: 'text-fg-muted',
  warning: 'text-warning',
  danger: 'text-danger',
};

/** The icon, the word and the colour all say the same thing; none of them says "fine" unless the last sync matched. */
function StatusBadge({ status }: { status: SyncStatus }) {
  const { m } = useI18n();
  const tone = statusTone(status);
  const Icon = TONE_ICON[tone];
  return (
    <span className={BADGE} data-testid="sync-status" data-status={status}>
      <Icon className={`size-4 ${TONE_COLOR[tone]}`} aria-hidden="true" />
      {m.github.status[status]}
    </span>
  );
}

/**
 * What the sync matched and left unmatched. It says no more than the row knows: no reason is tied to a name, nothing is
 * inferred from the tables, a name or reason this version does not know is a count or a sentence (never the raw value),
 * and nothing here says the dependencies are fine.
 */
function LockfileDetail({
  repo,
  status,
}: {
  repo: RepositoryItem;
  status: SyncStatus;
}) {
  const { m, locale } = useI18n();
  const g = m.github.lockfile;
  // Japanese puts no space after a full stop; English does
  const gap = locale === 'ja' ? '' : ' ';
  // Read again with the closed sets (an item that did not come through readConnections reads as not known)
  const d = readLockfileDetailItem(repo.lockfile);
  // Only these results write the columns: the others carry those of an older result, whatever the field says
  const writes =
    status === 'ok' ||
    status === 'no-lockfile' ||
    status === 'unsupported-lockfile';
  const known = writes && d.uncheckedKnown;
  const checked = status === 'ok' ? d.checked : null;
  const checkedUnknown = status === 'ok' && d.checkedUnknown && !checked;
  // The limit is said whenever something was checked, also when its name cannot be shown
  const limited =
    status === 'ok' &&
    (!!checked || checkedUnknown) &&
    d.reasons.includes('match-limited');
  const unchecked = known ? d.unchecked : [];
  const unnamed = known ? d.unknownCount : 0;
  const reasonKeys = known
    ? (['ecosystem-off', 'ecosystem-mismatch'] as const).filter(r =>
        d.reasons.includes(r)
      )
    : [];
  const listed = unchecked.length > 0 || unnamed > 0;
  const base = !known
    ? null
    : status === 'ok'
      ? listed
        ? g.baseOk
        : null
      : status === 'unsupported-lockfile'
        ? reasonKeys.length > 0
          ? g.baseUnsupportedWithReason
          : g.baseUnsupported
        : listed
          ? g.baseUnsupported
          : null;
  const unknownReason =
    (status === 'ok' || status === 'unsupported-lockfile') &&
    d.reasons.includes('unknown');
  if (
    !checked &&
    !checkedUnknown &&
    !limited &&
    !listed &&
    !base &&
    !unknownReason &&
    reasonKeys.length === 0
  )
    return null;
  const WarnIcon = TONE_ICON.warning;
  return (
    <div className="space-y-1" data-testid="lockfile-detail">
      {checked && (
        <p className="text-sm text-fg-muted" data-testid="lockfile-checked">
          {g.checkedLabel}:{' '}
          <span className="break-all font-mono text-fg">{checked}</span>
        </p>
      )}
      {checkedUnknown && (
        <p
          className="text-sm text-fg-muted"
          data-testid="lockfile-checked-unknown"
        >
          {g.checkedUnknown}
        </p>
      )}
      {limited && (
        <p className="text-sm text-fg" data-testid="lockfile-limited">
          <WarnIcon
            className={`inline size-4 align-text-bottom ${TONE_COLOR.warning}`}
            aria-hidden="true"
          />{' '}
          <span className="font-medium">{g.matchLimitedWord}</span>{' '}
          {g.matchLimited}
        </p>
      )}
      {unchecked.length > 0 && (
        <p className="text-sm text-fg-muted" data-testid="lockfile-unchecked">
          {g.uncheckedLabel}:{' '}
          {unchecked.map((name, i) => (
            <span key={name}>
              {i > 0 && ', '}
              <span className="break-all font-mono text-fg">{name}</span>
            </span>
          ))}
        </p>
      )}
      {unnamed > 0 && (
        <p className="text-sm text-fg-muted" data-testid="lockfile-unnamed">
          {format(g.unnamed, { count: String(unnamed) })}
        </p>
      )}
      {(base || reasonKeys.length > 0) && (
        <p className="text-sm text-fg-muted" data-testid="lockfile-base">
          {base}
          {reasonKeys.map(r => (
            <span key={r}>
              {gap}
              {r === 'ecosystem-off' ? g.reasonOff : g.reasonMismatch}
            </span>
          ))}
        </p>
      )}
      {unknownReason && (
        <p className="text-sm text-fg" data-testid="lockfile-unknown-reason">
          <WarnIcon
            className={`inline size-4 align-text-bottom ${TONE_COLOR.warning}`}
            aria-hidden="true"
          />{' '}
          {g.reasonUnknown}
        </p>
      )}
    </div>
  );
}

/** The state of the workflow check of a repository: the word, the icon and the colour say the same thing. */
function WorkflowStatusLine({ repo }: { repo: RepositoryItem }) {
  const { m } = useI18n();
  const g = m.github.workflow;
  const status = readWorkflowScanStatus(repo.workflowScanStatus);
  const tone = workflowStatusTone(status);
  const Icon = TONE_ICON[tone];
  return (
    <div data-testid="workflow-line" className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-fg-muted">{g.repoLabel}:</span>
        <span
          className={BADGE}
          data-testid="workflow-status"
          data-status={status}
        >
          <Icon className={`size-4 ${TONE_COLOR[tone]}`} aria-hidden="true" />
          {g.status[status]}
        </span>
      </div>
      <p className="text-sm text-fg-muted">{g.statusHint[status]}</p>
    </div>
  );
}

function RepositoryRow({
  repo,
  canToggle,
  installationRemoved,
  workflowOn,
  busy,
  onToggle,
}: {
  repo: RepositoryItem;
  canToggle: boolean;
  installationRemoved: boolean;
  /** The workflow check is on for the installation and the environment: its state is shown for an enabled repository */
  workflowOn: boolean;
  busy: boolean;
  onToggle: (repo: RepositoryItem, enabled: boolean) => void;
}) {
  const { m, locale } = useI18n();
  const t = m.github;
  const id = useId();
  const status = readSyncStatus(repo.syncStatus);
  const sw = repositorySwitch(repo, installationRemoved);
  // While its change is out the switch is aria-disabled (a press is ignored in onClick), so it keeps the focus (WCAG
  // 2.4.3). It is `disabled` only when it is blocked: when the answer leaves it blocked, the focus it had is given back
  const switchRef = useRef<HTMLButtonElement>(null);
  useRestoreFocus(busy, switchRef);

  const hint = repo.projectDeleted
    ? t.projectDeleted
    : installationRemoved && !repo.enabled
      ? t.toggleRemoved
      : null;
  return (
    <li className="space-y-2 px-4 py-3" data-testid="repo-row">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p
            id={`${id}-name`}
            className="break-all font-mono text-sm font-medium text-fg"
          >
            {repo.fullName}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
            <span className={BADGE}>{repo.private ? t.private : t.public}</span>
            <span>
              {format(t.defaultBranch, { branch: repo.defaultBranch })}
            </span>
            <span>
              {t.lastAttempt}:{' '}
              {repo.lastSyncedAt ? (
                <time dateTime={repo.lastSyncedAt}>
                  {formatDateTime(repo.lastSyncedAt, locale, UTC)}
                  {t.utc}
                </time>
              ) : (
                t.lastAttemptNone
              )}
            </span>
          </p>
        </div>

        {canToggle && sw.kind !== 'none' ? (
          <div className="flex items-center gap-2">
            <span id={`${id}-sw`} className="text-sm text-fg">
              {t.syncLabel}
            </span>
            <button
              ref={switchRef}
              type="button"
              role="switch"
              aria-checked={repo.enabled}
              aria-labelledby={`${id}-sw ${id}-name`}
              {...(hint ? { 'aria-describedby': `${id}-hint` } : {})}
              disabled={sw.kind === 'blocked'}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) onToggle(repo, !repo.enabled);
              }}
              className="group relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-line-strong bg-raised transition-colors disabled:cursor-not-allowed disabled:opacity-60 aria-checked:border-primary aria-checked:bg-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-60 motion-reduce:transition-none"
            >
              <span className="inline-block size-4 translate-x-1 rounded-full bg-fg-muted transition-transform group-aria-checked:translate-x-6 group-aria-checked:bg-on-primary motion-reduce:transition-none" />
            </button>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-fg-muted">{t.statusLabel}:</span>
        {!repo.enabled && (
          <span className={BADGE} data-testid="sync-disabled">
            <MinusCircleIcon
              className="size-4 text-fg-muted"
              aria-hidden="true"
            />
            {t.statusDisabled}
          </span>
        )}
        <StatusBadge status={status} />
        {repo.enabled && repo.syncPending && (
          <span className={BADGE} data-testid="sync-queued">
            <ArrowPathIcon
              className="size-4 text-fg-muted"
              aria-hidden="true"
            />
            {t.statusSyncing}
          </span>
        )}
      </div>
      <p className="text-sm text-fg-muted">
        {t.statusHint[status]}
        {!repo.enabled && ` ${t.statusDisabledHint}`}
        {repo.enabled && repo.syncPending && ` ${t.statusSyncingHint}`}
      </p>
      <LockfileDetail repo={repo} status={status} />
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-fg">
          {hint}
        </p>
      )}
      {workflowOn && repo.enabled && <WorkflowStatusLine repo={repo} />}
      {repo.projectId && (
        <p>
          <Link
            href={`/dashboard/projects/${encodeURIComponent(repo.projectId)}`}
            className={LINK}
          >
            {t.openProject}
            <span className="sr-only">
              {format(t.openProjectSr, { name: repo.fullName })}
            </span>
          </Link>
        </p>
      )}
    </li>
  );
}

/**
 * "Turn off" asks for a confirmation too: it deletes what the check kept (the findings and the vendor clues) and cannot
 * be taken back. Offered to OWNER / ADMIN, also while the environment's flag is off (what was kept stays until then).
 */
function DisableControl({
  busy,
  toggleRef,
  onConfirm,
}: {
  busy: boolean;
  /** The parent restores the focus to this button (and to the heading when it is replaced by the answer) */
  toggleRef: RefObject<HTMLButtonElement | null>;
  onConfirm: () => void;
}) {
  const { m } = useI18n();
  const g = m.github.workflow;
  const id = useId();
  const [open, setOpen] = useState(false);
  // Closing the question takes away the button that had the focus: the button that opened it takes it (kept while busy)
  const close = () => {
    setOpen(false);
    toggleRef.current?.focus();
  };
  return (
    <div className="space-y-2">
      <button
        type="button"
        ref={toggleRef}
        className={BTN}
        aria-expanded={open}
        aria-controls={open ? `${id}-confirm` : undefined}
        aria-disabled={busy || undefined}
        onClick={() => {
          if (!busy) setOpen(v => !v);
        }}
      >
        {g.disable}
      </button>
      {open && (
        <div
          id={`${id}-confirm`}
          data-testid="workflow-disable-confirm"
          className="space-y-2 rounded-lg border border-line-strong bg-raised px-3 py-3"
        >
          <p className="max-w-prose text-sm text-fg">{g.disableHint}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BTN}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (busy) return;
                close();
                onConfirm();
              }}
            >
              {g.disableConfirm}
            </button>
            <button
              type="button"
              className={BTN}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) close();
              }}
            >
              {g.cancel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Turning the workflow check on or off for the installation (ADR-0028 section 5). Before it is turned on, the range of
 * what is fetched and kept is shown in the words of ADR-0028 section 7 and has to be confirmed. While the environment's
 * flag is off the check is "stopped": nothing can be turned on, but an installation that has it on still says what was
 * kept and lets OWNER / ADMIN turn it off (which deletes it).
 */
function WorkflowScanSection({
  connection,
  canManage,
  busy,
  error,
  onWorkflowScan,
}: {
  connection: ConnectionItem;
  canManage: boolean;
  busy: boolean;
  error: string | null;
  onWorkflowScan: (connection: ConnectionItem, enable: boolean) => void;
}) {
  const { m, locale } = useI18n();
  const g = m.github.workflow;
  const id = useId();
  const [open, setOpen] = useState(false);
  const enabledAt = connection.workflowScanEnabledAt ?? null;
  const available = connection.workflowScanAvailable === true;
  const since = formatDateTime(enabledAt, locale, UTC);
  const act = onWorkflowScan;
  // One button opens the question (Enable or Disable), and it is the one that gets the focus back: kept while the change
  // is out (aria-disabled), and when the answer replaces it with the other one the heading takes it (WCAG 2.4.3)
  const toggleRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useRestoreFocus(busy, toggleRef, headingRef);
  const closeQuestion = () => {
    setOpen(false);
    toggleRef.current?.focus();
  };
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="space-y-2 border-t border-line pt-3"
      data-testid="workflow-scan"
      data-state={!available ? 'stopped' : enabledAt ? 'on' : 'off'}
    >
      <h4
        id={`${id}-title`}
        ref={headingRef}
        tabIndex={-1}
        className="text-sm font-semibold text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        {g.title}
      </h4>
      {!available ? (
        <>
          <div role="status" className="space-y-1">
            <p className="text-sm font-medium text-fg">{g.stopped}</p>
            <p className="text-sm text-fg-muted">{g.stoppedHint}</p>
            {enabledAt && (
              <p
                data-testid="workflow-stored-hint"
                className="text-sm text-fg-muted"
              >
                {g.stoppedStoredHint}
              </p>
            )}
          </div>
          {enabledAt && canManage && (
            <DisableControl
              busy={busy}
              toggleRef={toggleRef}
              onConfirm={() => act(connection, false)}
            />
          )}
        </>
      ) : enabledAt ? (
        <>
          <p className="text-sm text-fg">
            <span className={BADGE}>
              {since ? format(g.on, { date: `${since}${m.github.utc}` }) : g.on}
            </span>
          </p>
          <p className="text-sm text-fg-muted">{g.onHint}</p>
          <p className="text-sm text-fg-muted">{g.cliOnly}</p>
          {canManage && (
            <DisableControl
              busy={busy}
              toggleRef={toggleRef}
              onConfirm={() => act(connection, false)}
            />
          )}
        </>
      ) : (
        <>
          <p className="text-sm text-fg-muted">{g.offHint}</p>
          {canManage ? (
            <div className="space-y-2">
              <button
                type="button"
                ref={toggleRef}
                className={BTN_PRIMARY}
                aria-expanded={open}
                aria-controls={open ? `${id}-disclosure` : undefined}
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (!busy) setOpen(v => !v);
                }}
              >
                {g.enable}
              </button>
              {open && (
                <div
                  id={`${id}-disclosure`}
                  data-testid="workflow-disclosure"
                  className="space-y-2 rounded-lg border border-line-strong bg-raised px-3 py-3"
                >
                  <p className="text-sm font-medium text-fg">{g.enableTitle}</p>
                  <p className="max-w-prose text-sm text-fg">{g.disclosure}</p>
                  <p className="max-w-prose text-sm text-fg-muted">
                    {g.cliOnly}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={BTN_PRIMARY}
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (busy) return;
                        closeQuestion();
                        act(connection, true);
                      }}
                    >
                      {g.enableConfirm}
                    </button>
                    <button
                      type="button"
                      className={BTN}
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (!busy) closeQuestion();
                      }}
                    >
                      {g.cancel}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-fg-muted">{g.viewerHint}</p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  );
}

/** One connection's request of a new repository list: the handler and what the screen knows about it. */
export interface ListRequest {
  onRequest: (connection: ConnectionItem) => void;
  /** The request is in flight */
  busy: boolean;
  /**
   * What the last request said: a refusal (`error`) or a note that a list is already on its way. `stopped`: the sync is
   * stopped in this environment, so the hint that a list arrives in about a minute is not shown next to it
   */
  message: { text: string; error: boolean; stopped?: boolean } | null;
  /** The list was requested on this screen: its wait is shown whatever the state (a suspended one included) */
  requested: boolean;
}

function RequestListSection({
  connection,
  request,
}: {
  connection: ConnectionItem;
  request: ListRequest;
}) {
  const { m } = useI18n();
  const t = m.github;
  const id = useId();
  // The button stays `disabled` while the request is out and, once a list is on its way, until it lands: the focus comes
  // back to it when it can take it, and to its hint (the wait it describes) when it cannot (WCAG 2.4.3)
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hintRef = useRef<HTMLParagraphElement>(null);
  useRestoreFocus(request.busy, buttonRef, hintRef);
  return (
    <div className="space-y-1" data-testid="request-list">
      <button
        type="button"
        ref={buttonRef}
        className={BTN}
        disabled={request.busy || connection.repositoriesSyncPending}
        aria-describedby={request.message?.stopped ? undefined : `${id}-hint`}
        onClick={() => request.onRequest(connection)}
      >
        {request.busy ? t.requestingList : t.requestList}
      </button>
      {!request.message?.stopped && (
        <p
          id={`${id}-hint`}
          ref={hintRef}
          tabIndex={-1}
          className="text-sm text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {t.requestListHint}
        </p>
      )}
      {request.message && (
        <p
          role={request.message.error ? 'alert' : 'status'}
          className={`text-sm ${request.message.error ? 'text-danger' : 'text-fg-muted'}`}
        >
          {request.message.text}
        </p>
      )}
    </div>
  );
}

export default function ConnectionCard({
  connection,
  busyRepos,
  onToggle,
  now = new Date(),
  busyScan,
  scanError,
  onWorkflowScan,
  listRequest,
}: {
  connection: ConnectionItem;
  busyRepos: ReadonlySet<string>;
  onToggle: (repo: RepositoryItem, enabled: boolean) => void;
  now?: Date;
  /** The workflow check of this installation is being turned on or off */
  busyScan: boolean;
  scanError: string | null;
  onWorkflowScan: (connection: ConnectionItem, enable: boolean) => void;
  /** The request to list this installation's repositories again is in flight */
  /** Asking the worker to list the repositories again (offered to OWNER / ADMIN of a connection not removed) */
  listRequest?: ListRequest;
}) {
  const { m } = useI18n();
  const t = m.github;
  const id = useId();
  const [limit, setLimit] = useState(REPOSITORY_PAGE);
  const canManage = isManager(connection.role);
  const removed = connection.state === 'removed';
  const href = manageUrl(connection);
  const repos = connection.repositories;
  const shown = repos.slice(0, limit);
  const accountType =
    connection.accountType === 'User' ||
    connection.accountType === 'Organization'
      ? t.account[connection.accountType]
      : t.accountUnknown;
  const selection =
    connection.repositorySelection === 'all' ||
    connection.repositorySelection === 'selected'
      ? t.selection[connection.repositorySelection]
      : t.selectionUnknown;
  return (
    <section
      aria-labelledby={`${id}-title`}
      className={`${PANEL} divide-y divide-line`}
      data-testid="connection-card"
    >
      <div className="space-y-2 px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h3
            id={`${id}-title`}
            className="min-w-0 break-all text-base font-semibold text-fg"
          >
            {connection.accountLogin}
          </h3>
          <span className={BADGE}>{accountType}</span>
          <span className={BADGE}>{selection}</span>
          {connection.state !== 'active' && (
            <span className={BADGE} data-testid="installation-state">
              <ExclamationTriangleIcon
                className="size-4 text-warning"
                aria-hidden="true"
              />
              {t.installationState[connection.state]}
            </span>
          )}
        </div>
        {connection.state === 'suspended' && (
          <p className="text-sm text-fg">{t.suspendedHint}</p>
        )}
        {removed && <p className="text-sm text-fg">{t.removedHint}</p>}
        {(connection.state === 'active' ||
          (!!listRequest?.requested && !removed)) &&
          connection.repositoriesSyncPending && (
            <p
              data-testid="repos-syncing"
              className="flex items-center gap-1.5 text-sm text-fg-muted"
            >
              <ArrowPathIcon className="size-4" aria-hidden="true" />
              {listIsSlow(connection, now) ? t.syncingListSlow : t.syncingList}
            </p>
          )}
        {href && !removed && canManage && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="text-fg-muted">{t.guide.repoEntry}</span>
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK}
            >
              {t.manageOnGithub}
              <span className="sr-only"> {t.newTab}</span>
            </a>
          </p>
        )}
        {listRequest && !removed && canManage && (
          <RequestListSection connection={connection} request={listRequest} />
        )}
        {!removed && (
          <WorkflowScanSection
            connection={connection}
            canManage={canManage}
            busy={busyScan}
            error={scanError}
            onWorkflowScan={onWorkflowScan}
          />
        )}
        {atProjectLimit(connection) && (
          <p
            data-testid="too-many-repos"
            className="flex gap-2 rounded-lg border border-warning/50 bg-warning-subtle px-3 py-2 text-sm text-fg"
          >
            <ExclamationTriangleIcon
              className="mt-0.5 size-4 shrink-0 text-warning"
              aria-hidden="true"
            />
            {format(t.tooManyRepos, { limit: REPOSITORY_PROJECT_LIMIT })}
          </p>
        )}
      </div>

      {repos.length === 0 ? (
        !connection.repositoriesSyncPending && (
          <p className="px-4 py-3 text-sm text-fg-muted">{t.noRepos}</p>
        )
      ) : (
        <div>
          <p className="px-4 pt-3 text-xs text-fg-muted">
            {repos.length >= REPOSITORY_LISTED_MAX
              ? format(t.repoCountMax, { count: REPOSITORY_LISTED_MAX })
              : format(t.repoCount, { count: repos.length })}
          </p>
          <ul
            aria-label={format(t.repoListLabel, {
              account: connection.accountLogin,
            })}
            className="divide-y divide-line"
            data-testid="repo-list"
          >
            {shown.map(repo => (
              <RepositoryRow
                key={repo.id}
                repo={repo}
                canToggle={canManage}
                installationRemoved={removed}
                workflowOn={
                  connection.workflowScanAvailable === true &&
                  !!connection.workflowScanEnabledAt
                }
                busy={busyRepos.has(repo.id)}
                onToggle={onToggle}
              />
            ))}
          </ul>
          {repos.length > limit && (
            <div className="border-t border-line px-4 py-3">
              <button
                type="button"
                className={BTN}
                onClick={() => setLimit(n => n + REPOSITORY_PAGE)}
              >
                {format(t.showMore, { count: repos.length - limit })}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

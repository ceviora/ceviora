'use client';

import { useCallback, useEffect, useId, useRef, type ReactNode } from 'react';
import Link from 'next/link';
import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid';
import { useRestoreFocus } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { Rich } from '../../_shared/Rich';
import { BTN, BTN_PRIMARY, PANEL } from '../../_shared/ui';
import type { InstallFlow } from '@/app/lib/github/install';
import { isManager, type TeamRole } from '../../_shared/team';
import { TeamScreenFrame } from '../../TeamScreenFrame';
import ConnectionCard from './ConnectionCard';
import {
  resultKind,
  type ConnectionItem,
  type RepositoryItem,
  type ResultCode,
} from './model';

export interface GithubViewProps {
  state: 'loading' | 'error' | 'ready';
  teams: { id: string; name: string }[];
  teamId: string | null;
  onTeamChange: (teamId: string) => void;
  onRetry: () => void;
  /** The caller's role in the selected team. Connecting and switching are offered only to OWNER / ADMIN. */
  role: TeamRole | null;
  connections: ConnectionItem[];
  /** What `?github_install=` said (read once, then the URL is cleaned) */
  result: ResultCode | null;
  /** The login of the account that was just connected, when known */
  connectedLogin: string | null;
  onDismissResult: () => void;
  starting: boolean;
  /** The server said the App is not set up here (503 NOT_CONFIGURED) */
  notConfigured: boolean;
  startError: string | null;
  /** `authorize`: the account already has the App (reconnect, or another team) */
  onConnect: (flow: InstallFlow) => void;
  busyRepos: ReadonlySet<string>;
  toggleError: string | null;
  onToggle: (repo: RepositoryItem, enabled: boolean) => void;
  refreshing: boolean;
  onRefresh: () => void;
  /** Turns the workflow check of an installation on or off (OWNER / ADMIN; ADR-0028) */
  onWorkflowScan: (connection: ConnectionItem, enable: boolean) => void;
  /** Installations whose workflow check is being changed */
  busyScans: ReadonlySet<string>;
  /** The refusal of the last change, by installation */
  scanErrors: ReadonlyMap<string, string>;
  /** Asking the worker to list an installation's repositories again (OWNER / ADMIN), with its state by installation */
  listRequests?: {
    onRequest: (connection: ConnectionItem) => void;
    busy: ReadonlySet<string>;
    messages: ReadonlyMap<string, { text: string; error: boolean }>;
    requested: ReadonlySet<string>;
  };
  /** Injected so "taking long" is deterministic in tests */
  now?: Date;
}

const KIND_ICON = {
  success: CheckCircleIcon,
  info: InformationCircleIcon,
  failure: ExclamationTriangleIcon,
};
const KIND_COLOR = {
  success: 'text-success',
  info: 'text-fg-muted',
  failure: 'text-danger',
};
const KIND_BOX = {
  success: 'border-success/50 bg-success-subtle',
  info: 'border-line-strong bg-raised',
  failure: 'border-danger/50 bg-danger-subtle',
};

/** The anchor of "if it does not work" in the guide, which sits at the bottom of the page */
const TROUBLE_ID = 'github-guide-trouble';

function ResultBanner({
  code,
  login,
  onDismiss,
  claimFocus,
}: {
  code: ResultCode;
  login: string | null;
  onDismiss: () => void;
  /** True the first time this result is shown: only then may it take the focus */
  claimFocus: () => boolean;
}) {
  const { m } = useI18n();
  const t = m.github;
  const kind = resultKind(code);
  const ref = useRef<HTMLDivElement>(null);
  // The banner comes with the screen (after the page was read), its text already in it: a live region that appears with
  // its text is not always read. The focus tells it instead, once, when nothing else holds the focus (the person arrived
  // from GitHub and has not moved yet) (WCAG 4.1.3, 2.4.3)
  useEffect(() => {
    if (!claimFocus()) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    ref.current?.focus();
  }, [claimFocus]);
  const Icon = KIND_ICON[kind];
  const text =
    code === 'connected'
      ? login
        ? format(t.result.connected, { login })
        : t.result.connectedNoLogin
      : t.result[code];
  return (
    <div
      ref={ref}
      tabIndex={-1}
      // A failure interrupts; a success or a notice waits its turn
      role={kind === 'failure' ? 'alert' : 'status'}
      data-testid="install-result"
      data-code={code}
      className={`flex items-start gap-2 rounded-lg border px-4 py-3 ${KIND_BOX[kind]}`}
    >
      <Icon
        className={`mt-0.5 size-4 shrink-0 ${KIND_COLOR[kind]}`}
        aria-hidden="true"
      />
      <p className="min-w-0 flex-1 text-sm text-fg">
        <span className="font-medium">{t.resultKind[kind]}: </span>
        {text}
        {TROUBLE_CODES.includes(code) && (
          <>
            {' '}
            <a
              href={`#${TROUBLE_ID}`}
              className="inline-flex min-h-6 items-center text-link underline underline-offset-2"
            >
              {t.troubleLink}
            </a>
          </>
        )}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t.dismiss}
        className="-m-1 inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:text-fg"
      >
        <XMarkIcon className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/** What the connection does and keeps (ADR-0026 §10). It never says "does not read code" or "stores nothing". */
function AccessNotice() {
  const { m } = useI18n();
  const t = m.github;
  return (
    <div className="space-y-2">
      <p className="max-w-prose text-sm text-fg">{t.accessBrief}</p>
      <details data-testid="access-notice" className="text-sm">
        <summary className="list-item list-inside min-h-6 w-fit cursor-pointer py-0.5 font-medium text-fg marker:text-fg-muted">
          {t.accessTitle}
        </summary>
        <ul className="mt-2 max-w-prose list-disc space-y-1.5 pl-5 text-fg-muted">
          <li>{t.accessReadOnly}</li>
          <li>{t.accessContents}</li>
          <li>{t.accessMembers}</li>
          <li>{t.accessNoRaw}</li>
          <li>{t.accessStored}</li>
          <li>{t.accessNotify}</li>
          <li>
            <Rich
              text={t.accessCli}
              slots={{
                link: (
                  <Link
                    href="/dashboard/projects"
                    className="text-link underline underline-offset-2"
                  >
                    {t.accessCliLink}
                  </Link>
                ),
              }}
            />
          </li>
        </ul>
      </details>
    </div>
  );
}

/** Numbered steps of one task on this page; the button names are the real ones */
function Steps({ title, steps }: { title: string; steps: readonly string[] }) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-sm font-semibold text-fg">{title}</h3>
      <ol className="max-w-prose list-decimal space-y-1 pl-5 text-sm text-fg-muted">
        {steps.map(step => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </div>
  );
}

/**
 * Results whose message points to the fallback button ("Connect an account that already has the App") that lives
 * inside "if it does not work", so that part opens by itself. `not-authorized` is among them: its message tells the
 * reader to press that button after the organization owner approves the new permission.
 */
const TROUBLE_CODES: readonly ResultCode[] = [
  'not-authorized',
  'approval-requested',
  'state-invalid',
  'installation-not-found',
  'multiple-installations',
  'session-expired',
];

function UsageGuide({
  result,
  fallback,
}: {
  result: ResultCode | null;
  /** The button of the fallback route (OWNER / ADMIN only) */
  fallback: ReactNode;
}) {
  const { m } = useI18n();
  const g = m.github.guide;
  return (
    <section
      aria-labelledby="github-guide"
      data-testid="github-guide"
      className={`${PANEL} space-y-4 p-4`}
    >
      <h2 id="github-guide" className="text-base font-semibold text-fg">
        {g.title}
      </h2>
      <Steps title={g.firstTitle} steps={g.first} />
      <div className="space-y-1.5">
        <Steps title={g.reposTitle} steps={g.repos} />
        <p className="max-w-prose text-sm text-fg-muted">{g.reposNote}</p>
      </div>
      <Steps title={g.anotherTitle} steps={g.another} />
      <div data-testid="guide-lockfile" className="space-y-1.5">
        <h3 className="text-sm font-semibold text-fg">{g.lockfileTitle}</h3>
        <p className="max-w-prose text-sm text-fg-muted">{g.lockfileNone}</p>
        <p className="max-w-prose text-sm text-fg-muted">
          {g.lockfileUnsupported}
        </p>
        <p className="max-w-prose text-sm text-fg-muted">{g.lockfileCli}</p>
        <p>
          <Link
            href="/dashboard/projects"
            className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
          >
            {g.lockfileCliLink}
          </Link>
        </p>
      </div>
      <details
        id={TROUBLE_ID}
        data-testid="guide-trouble"
        open={result !== null && TROUBLE_CODES.includes(result)}
        className="space-y-2"
      >
        <summary className="list-item list-inside min-h-6 cursor-pointer py-1 text-sm font-semibold text-fg marker:text-fg-muted focus-visible:rounded-sm">
          {g.troubleTitle}
        </summary>
        <div className="mt-2 space-y-2">
          <p className="max-w-prose text-sm text-fg-muted">{g.troubleOrg}</p>
          <p className="max-w-prose text-sm text-fg-muted">{g.troubleBack}</p>
          {fallback}
        </div>
      </details>
    </section>
  );
}

/** The GitHub connection of a team: connect (OWNER / ADMIN), the connections and their repositories. Presentational. */
export default function GithubView(props: GithubViewProps) {
  const { m } = useI18n();
  const t = m.github;
  const {
    teams,
    teamId,
    role,
    connections,
    result,
    notConfigured,
    startError,
    starting,
  } = props;
  const canManage = isManager(role);
  const startErrorId = useId();
  // These buttons stay `disabled` while their request is out (what the screen's tests pin). A disabled button drops the
  // focus to the page: it comes back to the button when the request is over and it can take it again (WCAG 2.4.3)
  const installRef = useRef<HTMLButtonElement>(null);
  const authorizeRef = useRef<HTMLButtonElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  useRestoreFocus(starting, installRef);
  useRestoreFocus(starting, authorizeRef);
  useRestoreFocus(props.refreshing, refreshRef);
  const team = teams.find(x => x.id === teamId);
  // The result is shown again when the screen is read again (another team): it takes the focus only the first time
  const resultTold = useRef<ResultCode | null>(null);
  const claimResultFocus = useCallback(() => {
    if (resultTold.current === result) return false;
    resultTold.current = result;
    return true;
  }, [result]);

  return (
    <TeamScreenFrame
      title={t.title}
      description={t.description}
      loadingLabel={t.loading}
      noTeamsText={t.noTeams}
      testId="github"
      state={props.state}
      teams={teams}
      teamId={teamId}
      onTeamChange={props.onTeamChange}
      onRetry={props.onRetry}
    >
      {result && (
        <ResultBanner
          code={result}
          login={props.connectedLogin}
          onDismiss={props.onDismissResult}
          claimFocus={claimResultFocus}
        />
      )}

      <section
        aria-labelledby="github-connect"
        className={`${PANEL} space-y-4 p-4`}
      >
        <h2 id="github-connect" className="text-base font-semibold text-fg">
          {t.connectTitle}
        </h2>
        {team && (
          <div>
            <p
              data-testid="connect-team"
              className="text-sm font-medium text-fg"
            >
              {format(t.connectTarget, { team: team.name })}
            </p>
            {teams.length > 1 && (
              <p className="mt-1 text-sm text-fg-muted">
                {t.connectTargetHint}
              </p>
            )}
          </div>
        )}
        <AccessNotice />
        {canManage ? (
          <div className="space-y-2">
            <button
              type="button"
              ref={installRef}
              className={BTN_PRIMARY}
              disabled={starting || notConfigured}
              onClick={() => props.onConnect('install')}
            >
              {starting ? t.connecting : t.connect}
            </button>
            <div role="status" aria-live="polite">
              {notConfigured && (
                <p data-testid="not-configured" className="text-sm text-fg">
                  {t.notConfigured}{' '}
                  <span className="text-fg-muted">{t.notConfiguredHint}</span>
                </p>
              )}
            </div>
            {startError && (
              <p role="alert" className="text-sm text-danger">
                {startError}
              </p>
            )}
          </div>
        ) : (
          <p data-testid="connect-viewer" className="text-sm text-fg-muted">
            {t.connectViewer}
          </p>
        )}
      </section>

      <section aria-labelledby="github-list" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="github-list" className="text-base font-semibold text-fg">
            {t.listTitle}
          </h2>
          <button
            type="button"
            ref={refreshRef}
            className={BTN}
            onClick={props.onRefresh}
            disabled={props.refreshing}
          >
            {props.refreshing ? t.refreshing : t.refresh}
          </button>
        </div>
        <div role="alert">
          {props.toggleError && (
            <p className="text-sm text-danger">{props.toggleError}</p>
          )}
        </div>
        {connections.length === 0 ? (
          <p
            data-testid="connections-empty"
            className={`${PANEL} p-4 text-sm text-fg-muted`}
          >
            {t.listEmpty} {canManage ? t.listEmptyManager : t.listEmptyViewer}
          </p>
        ) : (
          <div className="space-y-4">
            {/* A connection removed on GitHub is history: the ones that still work come first (the order is kept) */}
            {[
              ...connections.filter(c => c.state !== 'removed'),
              ...connections.filter(c => c.state === 'removed'),
            ].map(c => (
              <ConnectionCard
                key={c.id}
                connection={c}
                busyRepos={props.busyRepos}
                {...(props.now ? { now: props.now } : {})}
                onToggle={props.onToggle}
                busyScan={props.busyScans.has(c.id)}
                scanError={props.scanErrors.get(c.id) ?? null}
                onWorkflowScan={props.onWorkflowScan}
                {...(props.listRequests
                  ? {
                      listRequest: {
                        onRequest: props.listRequests.onRequest,
                        busy: props.listRequests.busy.has(c.id),
                        message: props.listRequests.messages.get(c.id) ?? null,
                        requested: props.listRequests.requested.has(c.id),
                      },
                    }
                  : {})}
              />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="github-findings" className="space-y-2">
        <h2 id="github-findings" className="text-base font-semibold text-fg">
          {t.findingsTitle}
        </h2>
        <p className="max-w-prose text-sm text-fg-muted">{t.findingsText}</p>
        <p className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          <Link
            href={
              teamId
                ? `/dashboard/inbox?team=${encodeURIComponent(teamId)}`
                : '/dashboard/inbox'
            }
            className="inline-flex min-h-6 items-center text-link underline underline-offset-2"
          >
            {t.openInbox}
          </Link>
          <Link
            href="/dashboard/projects"
            className="inline-flex min-h-6 items-center text-link underline underline-offset-2"
          >
            {t.openProjects}
          </Link>
        </p>
      </section>

      <UsageGuide
        result={result}
        fallback={
          canManage ? (
            <div className="space-y-1">
              <button
                type="button"
                ref={authorizeRef}
                data-testid="connect-authorize"
                className={BTN}
                disabled={starting || notConfigured}
                aria-describedby={startError ? startErrorId : undefined}
                onClick={() => props.onConnect('authorize')}
              >
                {t.connectInstalled}
              </button>
              <p className="text-sm text-fg-muted">{t.connectInstalledHint}</p>
              {notConfigured && (
                <p className="text-sm text-fg">{t.guide.notConfiguredHere}</p>
              )}
              {startError && (
                <p id={startErrorId} className="text-sm text-danger">
                  {t.guide.startFailedHere}
                </p>
              )}
            </div>
          ) : null
        }
      />
    </TeamScreenFrame>
  );
}

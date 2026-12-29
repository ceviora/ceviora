'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  NoSymbolIcon,
} from '@heroicons/react/16/solid';
import {
  keepFocusOnEscape,
  useBusyAction,
  type PressSource,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { projectsApi, type ProjectsApi } from './api';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { CopyButton } from './CopyButton';
import { useLoad } from '../useLoad';
import {
  DEFAULT_EXPIRES_DAYS,
  MAX_EXPIRES_DAYS,
  MIN_EXPIRES_DAYS,
  TOKEN_NAME_MAX,
  formatDateTime,
  tokenStatus,
  validateTokenForm,
  type TokenItem,
  type TokenStatus,
} from './model';
import { Rich } from '../_shared/Rich';
import {
  BTN,
  BTN_DANGER,
  BTN_PRIMARY,
  FIELD_ERROR,
  HINT,
  INPUT,
  LABEL,
  PANEL,
} from '../_shared/ui';

export interface TokensPanelProps {
  projectId: string;
  api?: Pick<ProjectsApi, 'listTokens' | 'issueToken' | 'revokeToken'>;
  /** Injected so the status (expired) is deterministic in tests */
  now?: Date;
  /** True while an issue request is in flight: the page keeps the user here so the plaintext cannot be lost */
  onBusyChange?: (busy: boolean) => void;
}

const STATUS_ICON: Record<
  TokenStatus,
  { Icon: typeof CheckCircleIcon; color: string }
> = {
  active: { Icon: CheckCircleIcon, color: 'text-success' },
  revoked: { Icon: NoSymbolIcon, color: 'text-fg-muted' },
  expired: { Icon: ClockIcon, color: 'text-warning' },
};

function StatusBadge({ status }: { status: TokenStatus }) {
  const { m } = useI18n();
  const { Icon, color } = STATUS_ICON[status];
  return (
    <span
      data-status={status}
      className="inline-flex items-center gap-1 rounded border border-line px-1.5 py-0.5 text-xs text-fg"
    >
      <Icon className={`size-3.5 ${color}`} aria-hidden="true" />
      {m.projects.status[status]}
    </span>
  );
}

export default function TokensPanel({
  projectId,
  api = projectsApi,
  now: nowProp,
  onBusyChange,
}: TokensPanelProps) {
  const { m, locale } = useI18n();
  const t = m.projects;
  const id = useId();
  const now = nowProp ?? new Date();
  const load = useLoad(
    signal => api.listTokens(projectId, signal),
    [api, projectId]
  );
  const tokens = load.data;
  const loadError =
    load.state === 'error'
      ? load.status === 404
        ? ('notfound' as const)
        : ('error' as const)
      : null;

  const [name, setName] = useState('');
  const [days, setDays] = useState(String(DEFAULT_EXPIRES_DAYS));
  const [errors, setErrors] = useState<{ name?: string; days?: string }>({});
  // Both buttons stay focusable while their request is out (aria-disabled, not disabled): the focus is not dropped to the
  // page (WCAG 2.4.3). After the revoke the row's button is gone: the list heading takes the focus
  const listTitleRef = useRef<HTMLHeadingElement>(null);
  const issueAction = useBusyAction();
  const revokeAction = useBusyAction({ fallbackRef: listTitleRef });
  const busy = issueAction.busy;
  const revokeBusy = revokeAction.busy;
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issuanceDisabled, setIssuanceDisabled] = useState(false);

  // The plaintext lives only here, and only until the dialog is closed. Never persisted anywhere.
  const [issued, setIssued] = useState<{ secret: string; name: string } | null>(
    null
  );
  const [revoking, setRevoking] = useState<TokenItem | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  /** After a failed change the list may no longer be what the server has (a limit hit, a token already revoked) */
  const reload = load.reload;

  async function issue(event: React.FormEvent) {
    event.preventDefault();
    if (busy || issuanceDisabled) return;
    setIssueError(null);
    const found = validateTokenForm({ name, days }, t);
    setErrors(found);
    if (found.name || found.days) {
      document.getElementById(`${id}-${found.name ? 'name' : 'days'}`)?.focus();
      return;
    }
    await issueAction.run(
      async () => {
        const result = await api.issueToken(projectId, {
          name: name.trim(),
          expiresInDays: Number(days),
        });
        if (result.ok) {
          setIssued({
            secret: result.data.secret,
            name: result.data.token.name,
          });
          load.mutate(list => [result.data.token, ...(list ?? [])]);
          setName('');
          return;
        }
        reload();
        if (result.status === 503 && result.code === 'ISSUANCE_DISABLED') {
          setIssuanceDisabled(true);
        } else if (
          result.status === 409 &&
          result.code === 'TOO_MANY_ACTIVE_TOKENS'
        ) {
          setIssueError(t.tooManyActive);
        } else if (
          result.status === 409 &&
          result.code === 'PROJECT_BOUND_TO_GITHUB'
        ) {
          setIssueError(t.tokenBoundToGithub);
        } else if (result.status === 404) {
          setIssueError(t.issueNotFound);
        } else if (result.status === 429) {
          setIssueError(t.tooMany);
        } else if (result.status === 400) {
          setIssueError(t.checkInput);
        } else {
          setIssueError(t.issueFailed);
        }
      },
      undefined,
      // The button turns off for good when issuing is disabled: the first field takes the focus then
      () => document.getElementById(`${id}-name`)
    );
  }

  function revoke(source: PressSource) {
    if (!revoking) return;
    const target = revoking;
    void revokeAction.run(async () => {
      setRevokeError(null);
      const result = await api.revokeToken(projectId, target.id);
      if (result.ok) {
        load.mutate(
          list =>
            (list ?? []).map(t =>
              t.id === target.id
                ? { ...t, revokedAt: new Date().toISOString() }
                : t
            ),
          { keepState: true }
        );
        setRevoking(null);
      } else {
        reload();
        setRevokeError(
          result.status === 404
            ? t.revokeNotFound
            : result.status === 429
              ? t.tooMany
              : t.revokeFailed
        );
      }
    }, source);
  }

  const nameErr = errors.name ? `${id}-name-error` : undefined;
  const daysErr = errors.days ? `${id}-days-error` : undefined;

  return (
    <div className="space-y-4" data-testid="tokens-panel">
      <form
        onSubmit={issue}
        noValidate
        aria-labelledby={`${id}-issue`}
        className={`${PANEL} space-y-4 p-4`}
      >
        <h3 id={`${id}-issue`} className="text-base font-semibold text-fg">
          {t.issueTitle}
        </h3>
        <div className="grid gap-4 sm:grid-cols-[1fr_9rem]">
          <div>
            <label htmlFor={`${id}-name`} className={LABEL}>
              {t.fieldTokenName}
            </label>
            <input
              id={`${id}-name`}
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={TOKEN_NAME_MAX}
              autoComplete="off"
              placeholder={t.tokenNamePlaceholder}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={nameErr}
              className={INPUT}
            />
            {errors.name && (
              <p id={nameErr} className={FIELD_ERROR}>
                {errors.name}
              </p>
            )}
          </div>
          <div>
            <label htmlFor={`${id}-days`} className={LABEL}>
              {t.fieldDays}
            </label>
            <input
              id={`${id}-days`}
              type="number"
              inputMode="numeric"
              min={MIN_EXPIRES_DAYS}
              max={MAX_EXPIRES_DAYS}
              step={1}
              value={days}
              onChange={e => setDays(e.target.value)}
              aria-invalid={errors.days ? true : undefined}
              aria-describedby={[`${id}-days-hint`, daysErr]
                .filter(Boolean)
                .join(' ')}
              className={INPUT}
            />
            <p id={`${id}-days-hint`} className={HINT}>
              {format(t.daysHint, {
                min: MIN_EXPIRES_DAYS,
                max: MAX_EXPIRES_DAYS,
              })}
            </p>
            {errors.days && (
              <p id={daysErr} className={FIELD_ERROR}>
                {errors.days}
              </p>
            )}
          </div>
        </div>

        <p className={HINT}>{t.activeLimitHint}</p>

        {issuanceDisabled && (
          <p
            id={`${id}-disabled`}
            role="alert"
            data-testid="issuance-disabled"
            className="flex items-start gap-2 text-sm text-fg"
          >
            <ExclamationTriangleIcon
              className="mt-0.5 size-4 shrink-0 text-warning"
              aria-hidden="true"
            />
            {t.issuanceDisabled}
          </p>
        )}
        {issueError && (
          <p role="alert" className="text-sm text-danger">
            {issueError}
          </p>
        )}

        <button
          type="submit"
          disabled={issuanceDisabled}
          {...issueAction.buttonProps}
          aria-describedby={issuanceDisabled ? `${id}-disabled` : undefined}
          className={BTN_PRIMARY}
        >
          {busy ? t.issuing : t.issue}
        </button>
      </form>

      <section aria-labelledby={`${id}-list`}>
        <h3
          id={`${id}-list`}
          ref={listTitleRef}
          tabIndex={-1}
          className="mb-2 text-base font-semibold text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {t.issuedListTitle}
        </h3>
        {tokens === null && load.state === 'loading' && (
          <RowsSkeleton
            rows={2}
            label={t.loadingTokens}
            testId="tokens-loading"
          />
        )}
        {loadError && (
          <LoadError
            testId="tokens-error"
            message={loadError === 'notfound' ? t.notFoundTitle : undefined}
            onRetry={loadError === 'error' ? load.retry : undefined}
          />
        )}
        {tokens && tokens.length === 0 && (
          <p className="text-sm text-fg-muted" data-testid="tokens-empty">
            {t.tokensEmpty}
          </p>
        )}
        {tokens && tokens.length > 0 && (
          <ul
            className={`${PANEL} divide-y divide-line`}
            data-testid="tokens-list"
          >
            {tokens.map(token => {
              const status = tokenStatus(token, now);
              return (
                <li key={token.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-fg">
                        {token.name}
                      </p>
                      <p className="font-mono text-xs text-fg-muted">
                        {token.prefix}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={status} />
                      {status === 'active' && (
                        <button
                          type="button"
                          onClick={() => {
                            setRevokeError(null);
                            setRevoking(token);
                          }}
                          aria-label={format(t.revokeAria, {
                            name: token.name,
                          })}
                          className={BTN}
                        >
                          {t.revoke}
                        </button>
                      )}
                    </div>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:max-w-md">
                    <div>
                      <dt className="text-fg-muted">{t.fieldExpires}</dt>
                      <dd className="text-fg">
                        {formatDateTime(token.expiresAt, locale) ?? '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-fg-muted">{t.fieldLastUsed}</dt>
                      <dd className="text-fg">
                        {formatDateTime(token.lastUsedAt, locale) ??
                          t.neverUsed}
                      </dd>
                    </div>
                  </dl>
                  {token.issuerLeft && (
                    <p className="flex items-start gap-1.5 text-xs text-fg">
                      <ExclamationTriangleIcon
                        className="mt-0.5 size-3.5 shrink-0 text-warning"
                        aria-hidden="true"
                      />
                      {t.issuerLeft}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/*
        The plaintext is shown once. Escape and a click outside deliberately do nothing: a stray key press must not
        destroy the only copy. The button closes it, and closing drops the secret from state.
      */}
      <Dialog
        open={issued !== null}
        onClose={() => {}}
        // (it never closes by Escape: the focus must not leave it either, WCAG 2.4.3)
        {...keepFocusOnEscape(true)}
        className="relative z-50"
      >
        <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
        <div className="fixed inset-0 flex items-end justify-center p-4 sm:items-center">
          <DialogPanel className="w-full max-w-lg space-y-4 rounded-lg border border-line bg-panel p-5">
            <DialogTitle className="text-base font-semibold text-fg">
              {t.issuedTitle}
            </DialogTitle>
            <p
              id={`${id}-once`}
              className="flex items-start gap-2 text-sm text-fg"
            >
              <ExclamationTriangleIcon
                className="mt-0.5 size-4 shrink-0 text-warning"
                aria-hidden="true"
              />
              {t.issuedOnce}
            </p>
            <div>
              <label htmlFor={`${id}-secret`} className={LABEL}>
                {format(t.issuedSecretLabel, { name: issued?.name ?? '' })}
              </label>
              <input
                id={`${id}-secret`}
                readOnly
                value={issued?.secret ?? ''}
                onFocus={e => e.currentTarget.select()}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={`${id}-once`}
                className={`${INPUT} mt-1 font-mono`}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton
                text={issued?.secret ?? ''}
                label={t.copyToken}
                describedBy={`${id}-once`}
                autoFocus
              />
              <button
                type="button"
                onClick={() => setIssued(null)}
                className={`${BTN} ml-auto`}
              >
                {t.close}
              </button>
            </div>
          </DialogPanel>
        </div>
      </Dialog>

      <Dialog
        open={revoking !== null}
        onClose={() => !revokeBusy && setRevoking(null)}
        {...keepFocusOnEscape(revokeBusy)}
        className="relative z-50"
      >
        <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
        <div className="fixed inset-0 flex items-end justify-center p-4 sm:items-center">
          <DialogPanel className="w-full max-w-md space-y-4 rounded-lg border border-line bg-panel p-5">
            <DialogTitle className="text-base font-semibold text-fg">
              {t.revokeTitle}
            </DialogTitle>
            <p className="text-sm text-fg">
              <Rich
                text={t.revokeBody}
                slots={{
                  name: revoking?.name ?? '',
                  prefix: <span className="font-mono">{revoking?.prefix}</span>,
                }}
              />
            </p>
            {revokeError && (
              <p role="alert" className="text-sm text-danger">
                {revokeError}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!revokeBusy) setRevoking(null);
                }}
                {...revokeAction.buttonProps}
                data-autofocus
                className={BTN}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                onClick={revoke}
                {...revokeAction.buttonProps}
                className={BTN_DANGER}
              >
                {revokeBusy ? t.revoking : t.revokeNow}
              </button>
            </div>
          </DialogPanel>
        </div>
      </Dialog>
    </div>
  );
}

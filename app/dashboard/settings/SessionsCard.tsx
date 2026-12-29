'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircleIcon } from '@heroicons/react/16/solid';
import {
  ComputerDesktopIcon,
  DevicePhoneMobileIcon,
} from '@heroicons/react/24/outline';
import { watchFocusLoss } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { BTN, BTN_DANGER, BTN_DANGER_OUTLINE } from '../_shared/ui';
import type { ApiResult } from '../_shared/http';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { useLoad } from '../useLoad';
import { settingsApi } from './api';
import {
  describeAgent,
  failureOf,
  failureText,
  SESSIONS_SHOWN,
  groupSessions,
  relativeTime,
  type SessionItem,
} from './model';
import { Card, ConfirmDialog, Notice, goToLogin } from './SettingsCard';

type Target = SessionItem | 'all' | null;

/**
 * The sessions of the account (GET /api/user/sessions) and the two ways to end them. This device is pinned on top;
 * the other devices are listed below it, newest first (the newest few by default; the rest opens on request). A row
 * shows only what the API has: the device label made at login (a vocabulary value or null) and no IP address
 * (session-store.ts), so those parts are left out when empty and the times tell the rows apart.
 */
export function SessionsCard() {
  const { m, locale } = useI18n();
  const t = m.settings.sessions;
  // the moment of each load goes with its data: "3 days ago" is relative to it (the clock is not read in render)
  const load = useLoad(
    async (
      signal
    ): Promise<ApiResult<{ items: SessionItem[]; at: number }>> => {
      const reply = await settingsApi.listSessions(signal);
      if (!reply.ok)
        return { ok: false, status: reply.status, code: reply.code };
      return {
        ok: true,
        status: reply.status,
        data: { items: reply.data, at: Date.now() },
      };
    }
  );
  const [target, setTarget] = useState<Target>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const sessions = load.data?.items ?? [];
  const now = load.data?.at ?? 0;
  const { current, others, hidden } = groupSessions(sessions, expanded);
  const when = (iso: string | null) => formatDateTime(iso, locale);
  const deviceOf = (s: SessionItem) => describeAgent(s.userAgent);
  /**
   * What names a session to a person: its device, else when it started, else when it was last used (never presented
   * as the start); with none of these, a plain "Session"
   */
  const nameOf = (s: SessionItem) => {
    const device = deviceOf(s);
    if (device) return device;
    const started = when(s.createdAt);
    if (started) return format(t.untitledAt, { started });
    const last = when(s.lastActivity);
    return last ? format(t.untitledLastActive, { when: last }) : t.untitled;
  };

  async function confirm() {
    if (!target) return;
    setBusy(true);
    setError('');
    setMessage('');
    const reply =
      target === 'all'
        ? await settingsApi.endAllSessions()
        : await settingsApi.endSession(target.id);
    setBusy(false);
    setTarget(null);
    // ending all, or the session of this browser, drops the cookies: this tab is signed out
    if (reply.status === 200 && (target === 'all' || target.isCurrent))
      return goToLogin();
    if (reply.status === 200) {
      setMessage(t.ended);
      load.reload();
    } else if (reply.status === 404) {
      // another tab ended it first: the list is stale
      setMessage(t.alreadyEnded);
      load.reload();
    } else {
      setError(
        `${t.failed} ${failureText(m.settings, failureOf(reply.status), reply.retryAfter)}`
      );
    }
  }

  const dialog =
    target === null
      ? null
      : target === 'all'
        ? {
            title: t.endAllTitle,
            body: format(t.endAllBody, { count: sessions.length }),
            label: t.confirmAll,
          }
        : target.isCurrent
          ? {
              title: t.endCurrentTitle,
              body: t.endCurrentBody,
              label: t.confirm,
            }
          : {
              title: t.endTitle,
              body: format(t.endBody, {
                device: nameOf(target),
                last: when(target.lastActivity) ?? '',
              }),
              label: t.confirm,
            };

  /** One session. This device is marked with the words and an outline (not by colour alone). */
  const row = (s: SessionItem) => {
    const device = deviceOf(s);
    const last = when(s.lastActivity);
    const ago = relativeTime(s.lastActivity, locale, now);
    const started = when(s.createdAt);
    const Icon = /Android|iOS/.test(device ?? '')
      ? DevicePhoneMobileIcon
      : ComputerDesktopIcon;
    return (
      <li
        key={s.id}
        data-testid="session-row"
        className={
          s.isCurrent
            ? 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border border-success/50 bg-success-subtle px-3 py-2.5'
            : 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5'
        }
      >
        <div className="flex min-w-0 items-start gap-3">
          <Icon
            className="mt-0.5 size-5 shrink-0 text-fg-muted"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-0.5">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-fg">
              {nameOf(s)}
              {s.isCurrent && (
                <span className="inline-flex items-center gap-1 rounded-full border border-success/50 bg-panel px-2 py-0.5 text-xs font-medium text-success">
                  <CheckCircleIcon className="size-3.5" aria-hidden="true" />
                  {t.current}
                </span>
              )}
            </p>
            {last && (
              <p className="text-xs text-fg-muted">
                {t.lastActive}{' '}
                {ago ? format(t.lastActiveAgo, { when: last, ago }) : last}
              </p>
            )}
            {/* without a device name the title already says when it started */}
            {started && device && (
              <p className="text-xs text-fg-muted">
                {t.startedAt} {started}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          className={s.isCurrent ? BTN_DANGER_OUTLINE : BTN}
          onClick={() => setTarget(s)}
          aria-label={
            s.isCurrent
              ? t.endCurrentLabel
              : format(t.endLabel, { device: nameOf(s) })
          }
        >
          {t.end}
        </button>
      </li>
    );
  };

  // Shown while the list loads too (aria-disabled: a press does nothing yet), so the Tab order is the same before and
  // after the list arrives: a person who tabs on before it comes does not pass a button that is not there yet (WCAG 2.4.3)
  const listLoading = load.state === 'loading';
  const showEndAll =
    listLoading || (load.state === 'ready' && sessions.length > 0);
  // The button goes when a first load fails (a failure shows no "End all"), or when a reload finds no session: when it had
  // the focus, the focus goes to Retry, or to the card's heading when there is no Retry, instead of being dropped to the
  // page (WCAG 2.4.3). Whether it had the focus is read as it goes (the ref's cleanup runs before the button leaves the
  // page); the hand-back follows the button's going (`showEndAll`), not the load state, which a reload leaves `ready`
  const endAllLostFocus = useRef(false);
  const endAllElement = useRef<HTMLButtonElement | null>(null);
  const endAllRef = useCallback((el: HTMLButtonElement | null) => {
    if (!el) return;
    endAllElement.current = el;
    return () => {
      if (endAllElement.current === el) endAllElement.current = null;
      if (document.activeElement === el) endAllLostFocus.current = true;
    };
  }, []);
  const retryButton = () =>
    document.querySelector<HTMLElement>(
      '[data-testid="sessions-load-error"] button'
    );
  const stopWatch = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!endAllLostFocus.current) return;
    endAllLostFocus.current = false;
    stopWatch.current?.();
    stopWatch.current = watchFocusLoss(
      null,
      () => retryButton() ?? document.getElementById('sessions-title')
    );
  }, [showEndAll]);
  useEffect(() => () => stopWatch.current?.(), []);
  const endAll = showEndAll ? (
    <button
      ref={endAllRef}
      type="button"
      className={BTN_DANGER_OUTLINE}
      aria-disabled={listLoading || undefined}
      onClick={() => {
        if (!listLoading) setTarget('all');
      }}
    >
      {t.endAll}
    </button>
  ) : undefined;

  return (
    <Card
      id="sessions"
      title={t.title}
      description={t.description}
      action={endAll}
    >
      {load.state === 'loading' && (
        <RowsSkeleton rows={2} label={t.loading} testId="sessions-loading" />
      )}
      {load.state === 'error' && (
        <LoadError
          message={t.loadFailed}
          onRetry={load.retry}
          testId="sessions-load-error"
          // "End all" while the list loads (and after it); when the load fails again that button is gone, and the focus
          // goes to the new Retry (not to the heading the box would pick)
          focusFallback={() => endAllElement.current ?? retryButton()}
        />
      )}
      {load.state === 'ready' && sessions.length === 0 && (
        <p className="text-sm text-fg-muted" data-testid="sessions-empty">
          {t.empty}
        </p>
      )}
      {load.state === 'ready' && sessions.length > 0 && (
        <>
          {current.length > 0 && (
            <ul aria-label={t.currentGroup} className="space-y-2">
              {current.map(s => row(s))}
            </ul>
          )}
          <div className="space-y-2">
            <h3
              id="sessions-others-title"
              className="text-sm font-semibold text-fg"
            >
              {format(t.othersTitle, {
                count: sessions.length - current.length,
              })}
            </h3>
            {sessions.length === current.length ? (
              <p className="text-sm text-fg-muted" data-testid="sessions-alone">
                {t.othersEmpty}
              </p>
            ) : (
              <ul
                aria-labelledby="sessions-others-title"
                className="divide-y divide-line border-y border-line"
              >
                {others.map(s => row(s))}
              </ul>
            )}
          </div>
          {(hidden > 0 || (expanded && sessions.length > SESSIONS_SHOWN)) && (
            <button
              type="button"
              className={BTN}
              aria-expanded={expanded}
              onClick={() => setExpanded(v => !v)}
            >
              {expanded ? t.showLess : format(t.showMore, { count: hidden })}
            </button>
          )}
        </>
      )}
      <Notice kind="success" testId="sessions-done">
        {message}
      </Notice>
      <Notice kind="error" testId="sessions-error">
        {error}
      </Notice>
      <ConfirmDialog
        open={target !== null}
        title={dialog?.title ?? ''}
        body={dialog?.body ?? ''}
        confirmLabel={dialog?.label ?? ''}
        busyLabel={t.ending}
        busy={busy}
        onConfirm={confirm}
        onClose={() => setTarget(null)}
        testId="sessions-confirm"
      />
    </Card>
  );
}

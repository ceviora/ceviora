'use client';

import { useEffect, useRef } from 'react';
import { restoreFocus } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format, type Messages } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { BTN, BTN_DANGER } from '../_shared/ui';
import type { NewsFeedView } from './news-feeds-api';

type T = Messages['admin']['newsFeeds'];

/** Whether a closed code has its own sentence; anything else is "unknown cause" (the server never sends free text). */
function codeLabel(code: string | null, t: T): string {
  if (!code) return t.resultUnknown;
  if (code.startsWith('http-status:'))
    return format(t.codes.httpStatus, { status: code.slice(12) });
  if (code.startsWith('url-not-allowed:')) return t.codes.urlNotAllowed;
  return Object.hasOwn(t.codes, code)
    ? t.codes[code as keyof typeof t.codes]
    : t.codes.unknown;
}

/** The result of the last fetch as words (never by colour alone): succeeded / not modified / failed: <reason>. */
export function resultLabel(feed: NewsFeedView, t: T): string | null {
  switch (feed.lastFetchStatus) {
    case 'ok':
      return t.resultOk;
    case 'not_modified':
      return t.resultNotModified;
    case 'error':
      return `${t.resultError}: ${codeLabel(feed.lastFetchError, t)}`;
    default:
      return null;
  }
}

const RESULT_CLASS: Record<string, string> = {
  ok: 'border-success/50 text-success',
  not_modified: 'border-line text-fg-muted',
  error: 'border-danger/60 text-danger',
};

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** `https://` + the host in strong + the rest: the host is what the allowlist is about. */
function UrlText({ value }: { value: string | null }) {
  if (!value) return <span className="text-fg-muted">—</span>;
  const url = parseUrl(value);
  if (!url) return <span className="break-all font-mono text-xs">{value}</span>;
  return (
    <span className="break-all font-mono text-xs text-fg-muted">
      {`${url.protocol}//`}
      <strong className="font-semibold text-fg">{url.host}</strong>
      {`${url.pathname}${url.search}`}
    </span>
  );
}

export interface NewsFeedRowProps {
  feed: NewsFeedView;
  /** Display only: the buttons that change a feed (the API checks the role itself). */
  canWrite: boolean;
  /** A change to this feed is in flight (aria-disabled, not disabled: the pressed button keeps the focus, WCAG 2.4.3). */
  busy: boolean;
  /** A change to any feed is in flight: the other feeds' buttons wait (aria-disabled) */
  locked?: boolean;
  /** The unregister confirmation of this feed is open. */
  confirming: boolean;
  onToggle: () => void;
  /** Ask for the confirmation. */
  onUnregister: () => void;
  /** Confirmed: unregister. */
  onConfirm: () => void;
  onCancel: () => void;
}

/** The last fetch: its time and the result in words, or "not fetched yet". */
function LastFetchCell({ feed, t }: { feed: NewsFeedView; t: T }) {
  const { locale } = useI18n();
  const result = resultLabel(feed, t);
  const last = formatDateTime(feed.lastFetchedAt, locale);
  if (!last || !result) return <span className="text-fg-muted">{t.never}</span>;
  return (
    <>
      <span className="block text-fg-muted">{last}</span>
      <span
        className={`mt-1 inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${RESULT_CLASS[feed.lastFetchStatus ?? ''] ?? 'border-line text-fg-muted'}`}
      >
        {result}
      </span>
    </>
  );
}

type ActionsProps = Pick<
  NewsFeedRowProps,
  | 'feed'
  | 'busy'
  | 'locked'
  | 'confirming'
  | 'onToggle'
  | 'onUnregister'
  | 'onConfirm'
  | 'onCancel'
>;

/** Stop / resume / unregister, or (once asked) the unregister confirmation. */
export function NewsFeedRowActions({
  feed,
  busy,
  locked = false,
  confirming,
  onToggle,
  onUnregister,
  onConfirm,
  onCancel,
}: ActionsProps) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  const actionSr = format(t.actionSr, { name: feed.name });
  // Asking for the confirmation replaces the buttons the focus was on: the safe answer (No) takes it. When the
  // confirmation closes again the focus goes back to the feed's own Unregister button (WCAG 2.4.3).
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current)
      restoreFocus(
        null,
        document.getElementById(`news-feed-${feed.id}-unregister`)
      );
    wasConfirming.current = confirming;
  }, [confirming, feed.id]);
  if (confirming) {
    const confirmText = format(t.confirmUnregister, { name: feed.name });
    return (
      <div role="group" aria-label={confirmText} className="max-w-56 space-y-2">
        <p className="text-sm text-fg">{confirmText}</p>
        <div className="flex gap-2">
          <button
            type="button"
            className={BTN_DANGER}
            aria-disabled={busy || locked || undefined}
            onClick={onConfirm}
          >
            {t.confirmYes}
          </button>
          <button
            type="button"
            ref={cancelRef}
            className={BTN}
            aria-disabled={busy || undefined}
            onClick={() => {
              // (the request is out: closing the question would look like a cancel, but the answer is on its way)
              if (!busy) onCancel();
            }}
          >
            {t.confirmNo}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        className={BTN}
        aria-disabled={busy || locked || undefined}
        onClick={onToggle}
      >
        {feed.isActive ? t.stop : t.start}
        <span className="sr-only">{actionSr}</span>
      </button>
      <button
        type="button"
        id={`news-feed-${feed.id}-unregister`}
        className={BTN}
        aria-disabled={busy || locked || undefined}
        onClick={onUnregister}
      >
        {t.unregister}
        <span className="sr-only">{actionSr}</span>
      </button>
    </div>
  );
}

/** One feed as a table row: its facts, the last result in words, and (for a writer) the actions. */
export function NewsFeedRow(props: NewsFeedRowProps) {
  const { feed, canWrite } = props;
  const { m, locale } = useI18n();
  const t = m.admin.newsFeeds;
  const success = formatDateTime(feed.lastSuccessAt, locale);
  return (
    <tr data-testid={`news-feed-${feed.id}`} className="align-top">
      <th scope="row" className="px-4 py-3 font-medium text-fg">
        {feed.name}
      </th>
      <td className="px-2 py-3">
        <UrlText value={feed.url} />
      </td>
      <td className="px-2 py-3 text-fg-muted">{feed.type}</td>
      <td className="px-2 py-3">
        <span className={feed.isActive ? 'text-fg' : 'text-fg-muted'}>
          {feed.isActive ? t.active : t.stopped}
        </span>
      </td>
      <td className="px-2 py-3">
        <LastFetchCell feed={feed} t={t} />
      </td>
      <td className="px-2 py-3 text-fg-muted">{success ?? t.noSuccess}</td>
      <td className="px-2 py-3 text-fg-muted">{feed.lastItemCount ?? '—'}</td>
      {canWrite && (
        <td className="px-4 py-3">
          <NewsFeedRowActions {...props} />
        </td>
      )}
    </tr>
  );
}

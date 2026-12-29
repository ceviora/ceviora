'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDownIcon } from '@heroicons/react/16/solid';
import { useDemoMode } from '@/app/lib/demo-mode-context';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { formatDate } from '@/app/lib/i18n/format';
import { format } from '@/app/lib/i18n/messages';
import { restoreFocus } from '@/app/lib/a11y/busy-action';
import { RowsSkeleton } from '../_shared/shared';
import { BTN, PANEL } from '../_shared/ui';
import { useLoad } from '../useLoad';
import { historyApi, type HistoryApi } from './history-api';
import type { HistoryActor, HistoryItem } from './history-model';

/**
 * The history of the project's dependency responses: the findings that are over (ADR-0023 section 5, "History"). A
 * section that is closed at first: nothing is asked of the server until it is opened the first time, and once read it
 * is kept when closed again, until a response is confirmed on the same screen (`changes`). Shown to every member of the
 * team.
 */
export default function HistoryPanel({
  projectId,
  changes = 0,
  api = historyApi,
}: {
  projectId: string;
  /** A number that differs after something moved into the history: a history that was opened is read again. */
  changes?: number;
  api?: HistoryApi;
}) {
  const { m } = useI18n();
  const t = m.projects.history;
  const id = useId();
  const [open, setOpen] = useState(false);
  // Once opened, the list stays mounted (hidden when closed): a second opening does not ask again
  const [opened, setOpened] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <section
      id="history"
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 space-y-3"
      data-testid="history-panel"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg">
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => {
            setOpen(!open);
            setOpened(true);
          }}
          className="-mx-1 inline-flex min-h-9 items-center gap-1.5 rounded px-1 text-left hover:text-link"
        >
          <ChevronDownIcon
            className={`size-4 shrink-0 ${open ? '' : '-rotate-90'}`}
            aria-hidden="true"
          />
          {t.title}
        </button>
      </h2>
      <div id={`${id}-body`} hidden={!open} className="space-y-3">
        <p className="max-w-prose text-sm text-fg-muted">{t.hint}</p>
        {opened && (
          <HistoryList
            projectId={projectId}
            changes={changes}
            api={api}
            onFocusLost={() => restoreFocus(null, toggle.current)}
          />
        )}
      </div>
    </section>
  );
}

function HistoryList({
  projectId,
  changes,
  api,
  onFocusLost,
}: {
  projectId: string;
  changes: number;
  /** The element that had the focus in the list went away when the list was read again. */
  onFocusLost: () => void;
  api: HistoryApi;
}) {
  const { m } = useI18n();
  const demo = useDemoMode();
  const t = m.projects.history;
  const id = useId();
  const load = useLoad(
    signal => api.listHistory(projectId, signal),
    // `changes` is not an input of the call: a new number means that the answer is another one
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, projectId, changes]
  );
  // Pages read with "Show more" after the first, dropped when the first page is read again
  const [more, setMore] = useState<{
    items: HistoryItem[];
    nextCursor: string | null;
    from: unknown;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failedFrom, setFailedFrom] = useState<unknown>(null);
  // The item that takes the focus after a page came, and what the live text says about it
  const focusId = useRef<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const loading = useRef(false);
  const shownFirst = useRef<unknown>(null);

  const first = load.state === 'ready' ? load.data : null;
  const extra = more && more.from === first ? more : null;
  const items = first ? dedupe([...first.items, ...(extra?.items ?? [])]) : [];
  const nextCursor = extra ? extra.nextCursor : (first?.nextCursor ?? null);
  const moreFailed = first !== null && failedFrom === first;

  // The element of the list that has the focus: it can go away with the later pages when the first is read again
  const focused = useRef<Element | null>(null);
  // With the commit, not after the paint: an answer that comes in between must already see the new first page
  useLayoutEffect(() => {
    shownFirst.current = first;
  });
  // (in the layout effect, as in DependenciesPanel: a passive one leaves the focus nowhere for a moment)
  useLayoutEffect(() => {
    // After the render that has the new items (every render: the ref is empty unless a page just came)
    if (focusId.current)
      document.getElementById(`${id}-${focusId.current}`)?.focus();
    focusId.current = null;
    // The new item may not be there (its page was dropped by a new reading): only then is the focus still lost
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    onFocusLost();
  });

  const loadMore = async () => {
    if (!first || !nextCursor || loading.current) return;
    loading.current = true;
    setLoadingMore(true);
    setFailedFrom(null);
    setAnnounce('');
    const result = await api.listHistory(projectId, undefined, nextCursor);
    loading.current = false;
    setLoadingMore(false);
    // The first page was read again meanwhile: this page belongs to the old one
    if (shownFirst.current !== first) return;
    if (!result.ok) return setFailedFrom(first);
    const known = new Set(items.map(i => i.id));
    const added = result.data.items.filter(i => !known.has(i.id));
    setMore({
      items: [...(extra?.items ?? []), ...result.data.items],
      nextCursor: result.data.nextCursor,
      from: first,
    });
    setAnnounce(format(t.loadedMore, { count: added.length }));
    // The first new item; with none and no page left the button goes away, so the last item takes its focus
    focusId.current =
      added[0]?.id ??
      (result.data.nextCursor ? null : (items[items.length - 1]?.id ?? null));
  };

  return (
    <div
      className="space-y-3"
      onFocus={e => (focused.current = e.target)}
      onBlur={e => {
        // Left by the person: not removed, and not only the window that lost the focus (the element stays active then)
        if (e.target.isConnected && document.activeElement !== e.target)
          focused.current = null;
      }}
    >
      {load.state === 'loading' && (
        <RowsSkeleton rows={1} label={t.loading} testId="history-loading" />
      )}
      {load.state === 'error' && (
        <div
          role="status"
          data-testid="history-error"
          className={`${PANEL} flex flex-wrap items-center gap-x-3 gap-y-2 p-4`}
        >
          <p className="min-w-0 flex-1 text-sm text-fg">{t.failed}</p>
          <button type="button" onClick={load.retry} className={BTN}>
            {t.retry}
          </button>
        </div>
      )}
      {first && items.length === 0 && (
        <p className="text-sm text-fg-muted" data-testid="history-empty">
          {t.empty}
        </p>
      )}
      {items.length > 0 && (
        <ul className={`${PANEL} divide-y divide-line`}>
          {items.map(item => (
            <HistoryRow
              key={item.id}
              item={item}
              elementId={`${id}-${item.id}`}
            />
          ))}
        </ul>
      )}
      {!demo && items.some(i => i.advisories.some(a => a.summary)) && (
        <p
          className="break-words text-xs text-fg-muted"
          data-testid="history-attribution"
        >
          {m.inbox.advisoryAttribution}
        </p>
      )}
      {nextCursor && (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={BTN}
            aria-disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? t.loadingMore : t.loadMore}
          </button>
          <div role="status" aria-live="polite">
            {moreFailed && (
              <p className="text-sm text-danger">{t.moreFailed}</p>
            )}
          </div>
        </div>
      )}
      <div role="status" aria-live="polite" className="sr-only">
        {announce}
      </div>
    </div>
  );
}

function actorText(
  actor: HistoryActor,
  t: ReturnType<typeof useI18n>['m']['projects']['history']
): string {
  if (actor.kind === 'deleted') return t.deletedUser;
  const who = actor.kind === 'named' ? actor.name : t.nameless;
  return actor.former ? format(t.former, { who }) : who;
}

function HistoryRow({
  item,
  elementId,
}: {
  item: HistoryItem;
  elementId: string;
}) {
  const { m, locale } = useI18n();
  const t = m.projects.history;
  const date = (iso: string) => formatDate(iso, locale) ?? iso;
  const firstSeen = date(item.firstSeenAt);
  const detected = date(item.openedAt);
  const shown = item.advisories.length;
  return (
    <li
      id={elementId}
      tabIndex={-1}
      data-testid="history-item"
      className="space-y-1.5 py-3 text-sm focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <p className="break-words text-fg">
        <span className="font-medium">
          {item.name}@{item.version}
        </span>{' '}
        <span className="text-xs text-fg-muted">
          {item.isMalicious ? t.malicious : t.vulnerable} · {item.ecosystem}
        </span>
      </p>
      <p className="flex flex-wrap gap-x-4 text-fg-muted">
        {firstSeen !== detected && (
          <span>{format(t.firstSeen, { date: firstSeen })}</span>
        )}
        <span>{format(t.detected, { date: detected })}</span>
        <span>{format(t.resolved, { date: date(item.resolvedAt) })}</span>
        {item.recurred && <span>{t.recurred}</span>}
      </p>
      <p className="text-fg" data-testid="history-actor">
        {item.acknowledgedBy && item.acknowledgedAt
          ? item.acknowledgerUnlinked && item.acknowledgedBy.kind === 'deleted'
            ? format(t.confirmedUnlinked, { date: date(item.acknowledgedAt) })
            : format(t.confirmedBy, {
                who: actorText(item.acknowledgedBy, t),
                date: date(item.acknowledgedAt),
              })
          : item.recurred && item.isMalicious
            ? t.recurredUnconfirmed
            : t.autoResolved}
      </p>
      <details>
        <summary className="inline-flex min-h-6 cursor-pointer items-center text-link underline underline-offset-2">
          {item.advisoryCount > shown
            ? format(t.advisoriesCut, {
                count: item.advisoryCount,
                shown,
              })
            : format(t.advisories, { count: item.advisoryCount })}
        </summary>
        <ul className="mt-1 space-y-1 pl-4">
          {item.advisories.map(a => (
            <li key={a.id} className="break-words">
              <span className="font-mono text-xs">{a.id}</span>
              {a.withdrawn && (
                <span className="ml-1 text-xs text-fg-muted">
                  ({t.withdrawn})
                </span>
              )}
              {a.summary && <span className="text-fg-muted"> {a.summary}</span>}
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

/** The key is the smallest row id of the item: an item that moved between two pages could come twice, keep the first. */
function dedupe(items: HistoryItem[]): HistoryItem[] {
  const seen = new Set<string>();
  return items.filter(i => !seen.has(i.id) && seen.add(i.id) !== undefined);
}

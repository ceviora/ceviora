'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRestoreFocus } from '@/app/lib/a11y/busy-action';
import { SourceLinks } from '@/app/components/SourceLinks';
import { useDemoMode } from '@/app/lib/demo-mode-context';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime, plural } from '@/app/lib/i18n/format';
import Link from 'next/link';
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { BellIcon } from '@heroicons/react/24/outline';
import { displayNotificationLink } from '@/app/lib/notifications/link';
import { FINDING_NOTIFICATION_TYPE } from '@/app/lib/notifications/finding-notification-type';
import { useNotificationSignal } from '@/hooks/useNotificationSignal';
import { sessionFetch } from '@/app/lib/http/session-fetch';

/**
 * The bell of the top bar (PTL-8'). The source of truth is the API: GET /api/notifications/unread-count for the badge,
 * GET /api/notifications for the list. The Socket.IO `notification` event only says "read again"; it never carries
 * text that is shown. Nothing here is mixed with `useSocket`'s in-memory alert list.
 *
 * Text and links: title and body are rendered as text (React escapes them; never as HTML), and every href passes
 * `displayNotificationLink` (the same check as on write and in the API), falling back to /dashboard.
 *
 * Accessibility: a Popover (button + panel, Escape closes and returns focus to the button, the panel is not a modal).
 * The button's name carries the unread count (the badge itself is hidden from assistive tech, so it is not read
 * twice). A polite status region announces only when the count goes UP after the first load.
 */
export interface BellNotification {
  id: string;
  type: string;
  severity: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
}

const PAGE_SIZE = 20;
const REFRESH_DEBOUNCE_MS = 300;

async function request(
  url: string,
  init?: RequestInit
): Promise<Record<string, unknown> | null> {
  try {
    const response = await sessionFetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const isItem = (v: unknown): v is BellNotification =>
  !!v &&
  typeof v === 'object' &&
  typeof (v as BellNotification).id === 'string' &&
  typeof (v as BellNotification).title === 'string' &&
  typeof (v as BellNotification).body === 'string';

export function NotificationBell() {
  const { m, locale } = useI18n();
  const demo = useDemoMode();
  const t = m.notifications;
  // loadCount は購読の都合で作り直さないので、最新の文言と言語は ref から読む
  const announce = useRef({ forms: t.unreadAnnounce, locale });
  useEffect(() => {
    announce.current = { forms: t.unreadAnnounce, locale };
  }, [t.unreadAnnounce, locale]);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<BellNotification[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  // The last failure came from "Show more" (the person asked for it): only that one interrupts with an alert
  const [failedMore, setFailedMore] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const open = useRef(false);
  // "Show more" keeps the focus while the next page is out (aria-disabled, not disabled); when the last page came and the
  // button went, the focus moves to the panel's heading (WCAG 2.4.3)
  const showMoreRef = useRef<HTMLButtonElement>(null);
  const panelTitleRef = useRef<HTMLHeadingElement>(null);
  useRestoreFocus(state === 'loading', showMoreRef, panelTitleRef);
  const loadedCount = useRef(false);
  const lastCount = useRef(0);

  const countRequest = useRef(0);
  const loadCount = useCallback(async () => {
    // Responses can arrive out of order: only the latest request may set the count
    const mine = ++countRequest.current;
    const body = await request('/api/notifications/unread-count');
    if (mine !== countRequest.current) return;
    const count = body?.['count'];
    if (typeof count !== 'number') return;
    if (loadedCount.current && count > lastCount.current)
      setAnnouncement(
        format(plural(count, announce.current.locale, announce.current.forms), {
          count,
        })
      );
    loadedCount.current = true;
    lastCount.current = count;
    setUnread(count);
  }, []);

  const loadList = useCallback(async (cursor?: string) => {
    setState('loading');
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) query.set('cursor', cursor);
    const body = await request(`/api/notifications?${query}`);
    const page = body?.['items'];
    if (!Array.isArray(page)) {
      setFailedMore(!!cursor);
      setState('error');
      return;
    }
    setFailedMore(false);
    const fresh = page.filter(isItem);
    setItems(prev => {
      if (!cursor) return fresh;
      const known = new Set(prev.map(i => i.id));
      return [...prev, ...fresh.filter(i => !known.has(i.id))];
    });
    const next = body?.['nextCursor'];
    setNextCursor(typeof next === 'string' ? next : null);
    setState('idle');
  }, []);

  // A burst of signals (one per stored notification) is one read
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = useCallback(() => {
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => {
      debounce.current = null;
      void loadCount();
      if (open.current) void loadList();
    }, REFRESH_DEBOUNCE_MS);
  }, [loadCount, loadList]);
  useEffect(
    () => () => {
      if (debounce.current) clearTimeout(debounce.current);
    },
    []
  );

  useEffect(() => {
    void loadCount();
    const onFocus = () => void loadCount();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadCount]);

  useNotificationSignal(refresh);

  const markRead = async (id: string) => {
    const target = items.find(i => i.id === id);
    if (!target || target.readAt) return;
    const body = await request(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      {
        method: 'PATCH',
      }
    );
    if (!body) return;
    const now = new Date().toISOString();
    setItems(prev => prev.map(i => (i.id === id ? { ...i, readAt: now } : i)));
    void loadCount();
  };

  const markAllRead = async () => {
    // Up to the newest notification on the screen: one that arrived meanwhile stays unread
    const newest = items[0];
    if (!newest) return;
    const body = await request('/api/notifications/read-all', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ before: newest.createdAt }),
    });
    if (!body) return;
    const now = new Date().toISOString();
    setItems(prev => prev.map(i => (i.readAt ? i : { ...i, readAt: now })));
    void loadCount();
  };

  const label =
    unread > 0
      ? format(plural(unread, locale, t.bellUnread), { count: unread })
      : t.bell;

  return (
    <Popover className="relative">
      {({ open: isOpen }) => (
        <PopoverState
          isOpen={isOpen}
          onChange={value => {
            open.current = value;
            if (value) void loadList();
          }}
        >
          <PopoverButton
            aria-label={label}
            className="relative grid size-8 place-items-center rounded-md text-fg-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-focus"
          >
            <BellIcon className="size-5" aria-hidden="true" />
            {unread > 0 && (
              <span
                aria-hidden="true"
                data-testid="bell-badge"
                className="absolute -right-0.5 -top-0.5 grid min-w-4 place-items-center rounded-full bg-danger-solid px-1 text-[10px] font-semibold leading-4 text-danger-on"
              >
                {unread > 99 ? '99+' : unread}
              </span>
            )}
          </PopoverButton>
          <span role="status" aria-live="polite" className="sr-only">
            {announcement}
          </span>
          <PopoverPanel
            anchor={{ to: 'bottom end', gap: 8 }}
            className="z-50 w-[min(24rem,calc(100vw-2rem))] rounded-lg border border-line bg-panel shadow-lg focus:outline-none"
          >
            {({ close }) => (
              <section aria-label={t.listLabel}>
                <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
                  <h2
                    ref={panelTitleRef}
                    tabIndex={-1}
                    className="text-sm font-medium text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  >
                    {t.title}
                  </h2>
                  <button
                    type="button"
                    onClick={() => void markAllRead()}
                    disabled={unread === 0 || items.length === 0}
                    className="rounded-md px-2 py-1 text-xs text-link hover:bg-raised disabled:cursor-not-allowed disabled:text-fg-muted"
                  >
                    {t.markAllRead}
                  </button>
                </div>
                <div className="max-h-[min(28rem,70dvh)] overflow-y-auto">
                  {state === 'error' && items.length === 0 ? (
                    <div className="px-3 py-6 text-center text-sm text-fg-muted">
                      <p>{t.loadFailed}</p>
                      <button
                        type="button"
                        onClick={() => void loadList()}
                        className="mt-2 rounded-md border border-line px-2.5 py-1 text-xs text-fg hover:bg-raised"
                      >
                        {t.retry}
                      </button>
                    </div>
                  ) : items.length === 0 ? (
                    <p className="px-3 py-6 text-center text-sm text-fg-muted">
                      {state === 'loading' ? t.loading : t.empty}
                    </p>
                  ) : (
                    <ul className="divide-y divide-line">
                      {items.map(item => (
                        <li key={item.id} className="px-3 py-2.5">
                          <div className="flex items-start gap-2">
                            <span
                              aria-hidden="true"
                              className={`mt-1.5 size-2 shrink-0 rounded-full ${item.readAt ? 'bg-transparent' : 'bg-primary'}`}
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium text-fg">
                                {!item.readAt && (
                                  <span className="sr-only">
                                    {t.unreadPrefix}
                                  </span>
                                )}
                                <span className="mr-1.5 rounded border border-line px-1 text-[11px] font-normal text-fg-muted">
                                  {t.severity[
                                    item.severity as keyof typeof t.severity
                                  ] ?? item.severity}
                                </span>
                                <Link
                                  href={displayNotificationLink(item.link)}
                                  onClick={() => {
                                    void markRead(item.id);
                                    close();
                                  }}
                                  className="break-words underline-offset-2 hover:underline"
                                >
                                  {item.title}
                                </Link>
                              </p>
                              <p className="mt-1 whitespace-pre-line break-words text-xs text-fg-muted">
                                {item.body}
                              </p>
                              <div className="mt-1.5 flex items-center justify-between gap-2">
                                <time
                                  dateTime={item.createdAt}
                                  className="text-[11px] text-fg-muted"
                                >
                                  {formatDateTime(item.createdAt, locale) ?? ''}
                                </time>
                                {!item.readAt && (
                                  <button
                                    type="button"
                                    onClick={() => void markRead(item.id)}
                                    aria-label={format(t.markReadAria, {
                                      title: item.title,
                                    })}
                                    className="rounded-md px-1.5 py-0.5 text-xs text-link hover:bg-raised"
                                  >
                                    {t.markRead}
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {!demo &&
                    items.some(i => i.type === FINDING_NOTIFICATION_TYPE) && (
                      <p
                        className="border-t border-line px-3 py-2 text-[11px] text-fg-muted break-words"
                        data-testid="bell-advisory-attribution"
                      >
                        <SourceLinks text={t.advisoryAttribution} />
                      </p>
                    )}
                  {state === 'error' && items.length > 0 && (
                    <p
                      role={failedMore ? 'alert' : undefined}
                      className="border-t border-line px-3 py-2 text-center text-xs text-danger"
                    >
                      {t.loadFailed}
                    </p>
                  )}
                  {nextCursor && (
                    <div className="border-t border-line p-2 text-center">
                      <button
                        ref={showMoreRef}
                        type="button"
                        onClick={() => {
                          if (state !== 'loading') void loadList(nextCursor);
                        }}
                        aria-disabled={state === 'loading' || undefined}
                        className="rounded-md px-2.5 py-1 text-xs text-link hover:bg-raised aria-disabled:cursor-not-allowed aria-disabled:text-fg-muted aria-disabled:hover:bg-transparent"
                      >
                        {t.showMore}
                      </button>
                    </div>
                  )}
                </div>
              </section>
            )}
          </PopoverPanel>
        </PopoverState>
      )}
    </Popover>
  );
}

/** Reports the open state of the Popover (a render prop cannot run an effect itself). */
function PopoverState({
  isOpen,
  onChange,
  children,
}: {
  isOpen: boolean;
  onChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const previous = useRef<boolean | null>(null);
  useEffect(() => {
    if (previous.current === isOpen) return;
    previous.current = isOpen;
    onChange(isOpen);
  }, [isOpen, onChange]);
  return <>{children}</>;
}

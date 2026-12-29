'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { restoreFocus, useBusyAction } from '@/app/lib/a11y/busy-action';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { BTN_PRIMARY, PANEL, SCROLL_X } from '../_shared/ui';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { useLoad } from '../useLoad';
import Gate, { canAccess } from './Gate';
import NewsFeedForm from './NewsFeedForm';
import { NewsFeedRow } from './NewsFeedRows';
import { errorMessage } from './model';
import {
  newsFeedsApi,
  type NewsFeedView,
  type NewsFeedsApi,
  type NewsFeedsPayload,
} from './news-feeds-api';

export default function NewsFeedsAdmin({
  api = newsFeedsApi,
}: {
  api?: NewsFeedsApi;
}) {
  return (
    <Gate access="admin">
      <NewsFeedsBody api={api} />
    </Gate>
  );
}

function NewsFeedsBody({ api }: { api: NewsFeedsApi }) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  const { user } = useAuth();
  // Display only: every write is checked again by the API
  const canWrite = canAccess(user?.role, 'super');
  const load = useLoad(signal => api.listNewsFeeds(signal));
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [statusTick, setStatusTick] = useState(0);
  const action = useBusyAction({ fallbackRef: statusRef });

  const data = load.data;

  const say = (text: string) => {
    setProblem('');
    setMessage(text);
    setStatusTick(n => n + 1);
  };
  // After the message is rendered: the status text is display:none while it is empty, so it cannot take the focus before
  useEffect(() => {
    if (statusTick > 0) statusRef.current?.focus();
  }, [statusTick]);
  // Cancel closes the form that had the focus and says nothing: the page heading takes the focus (as on the vendor
  // catalog), or it would drop to the page (WCAG 2.4.3)
  const [closedTick, setClosedTick] = useState(0);
  useEffect(() => {
    if (closedTick > 0) restoreFocus(null);
  }, [closedTick]);

  async function run(
    feed: NewsFeedView,
    work: () => Promise<{
      ok: boolean;
      status: number;
      code?: string | undefined;
    }>,
    done: string
  ) {
    // The confirmation stays open while the work is out (its button keeps the focus) and closes with the answer; a feed
    // that was unregistered leaves the list: the focus goes back to the feed's own button after a failure and to the
    // result text after a success (WCAG 2.4.3)
    // (the buttons are aria-disabled meanwhile: a press does nothing)
    if (busyId !== null || load.reloading) return;
    await action.run(
      async () => {
        setBusyId(feed.id);
        setMessage('');
        setProblem('');
        const result = await work();
        setBusyId(null);
        setConfirming(null);
        if (result.ok) {
          say(format(done, { name: feed.name }));
          return load.reload();
        }
        setProblem(
          errorMessage(
            result,
            {
              rejected: t.actionFailed,
              forbidden: t.actionForbidden,
              notFound: t.actionNotFound,
              tooMany: t.errors.tooMany,
              failed: t.actionFailed,
            },
            {}
          )
        );
        // a feed that is gone or changed under us: show the list as it is now
        if (result.status === 404) load.reload();
      },
      undefined,
      () => document.getElementById(`news-feed-${feed.id}-unregister`)
    );
  }

  return (
    <>
      <NewsFeedsHeader
        data={data}
        showCreate={canWrite && !!data && !creating}
        onCreate={() => {
          setMessage('');
          setProblem('');
          setCreating(true);
        }}
      />

      <p
        ref={statusRef}
        role="status"
        tabIndex={-1}
        className="text-sm text-success empty:hidden"
      >
        {message}
      </p>
      <p role="alert" className="text-sm text-danger empty:hidden">
        {problem}
      </p>

      {creating && data && canWrite && (
        <NewsFeedForm
          info={data}
          api={api}
          onCancel={() => {
            setCreating(false);
            setClosedTick(n => n + 1);
          }}
          onSaved={name => {
            setCreating(false);
            say(format(t.saved, { name }));
            load.reload();
          }}
        />
      )}

      <FeedList
        load={load}
        canWrite={canWrite}
        busyId={busyId}
        locked={busyId !== null || load.reloading}
        confirming={confirming}
        onToggle={feed =>
          run(
            feed,
            () => api.updateNewsFeed(feed.id, { isActive: !feed.isActive }),
            feed.isActive ? t.stoppedDone : t.startedDone
          )
        }
        // (while a request is out for one feed, the question of another would be closed by its answer)
        onUnregister={feed => {
          if (busyId === null && !load.reloading) setConfirming(feed.id);
        }}
        onConfirm={feed =>
          run(feed, () => api.deleteNewsFeed(feed.id), t.unregisteredDone)
        }
        onCancel={() => setConfirming(null)}
      />
    </>
  );
}

function NewsFeedsHeader({
  data,
  showCreate,
  onCreate,
}: {
  data: NewsFeedsPayload | null;
  showCreate: boolean;
  onCreate: () => void;
}) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
        {data && (
          <p className="mt-1 text-sm text-fg-muted">
            {format(t.count, { count: data.feeds.length, limit: data.limit })}
          </p>
        )}
      </div>
      {showCreate && (
        <button type="button" className={BTN_PRIMARY} onClick={onCreate}>
          {t.create}
        </button>
      )}
    </header>
  );
}

interface FeedListProps {
  load: {
    state: string;
    data: NewsFeedsPayload | null;
    retry: () => void;
  };
  canWrite: boolean;
  busyId: string | null;
  /** A request is out, or its answer is being loaded: every button waits */
  locked: boolean;
  confirming: string | null;
  onToggle: (feed: NewsFeedView) => void;
  onUnregister: (feed: NewsFeedView) => void;
  onConfirm: (feed: NewsFeedView) => void;
  onCancel: () => void;
}

/** Loading, error, empty or the table: one of them. */
function FeedList({ load, ...rest }: FeedListProps) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  if (load.state === 'loading')
    return <RowsSkeleton label={t.loading} testId="news-feeds-loading" />;
  if (load.state === 'error')
    return <LoadError onRetry={load.retry} testId="news-feeds-error" />;
  if (load.state !== 'ready' || !load.data) return null;
  if (load.data.feeds.length === 0)
    return <p className="text-sm text-fg-muted">{t.empty}</p>;
  return <FeedTable feeds={load.data.feeds} {...rest} />;
}

function FeedTable({
  feeds,
  canWrite,
  busyId,
  locked,
  confirming,
  onToggle,
  onUnregister,
  onConfirm,
  onCancel,
}: Omit<FeedListProps, 'load'> & { feeds: NewsFeedView[] }) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  const captionId = useId();
  const columns = [
    t.colName,
    t.colUrl,
    t.colType,
    t.colActive,
    t.colLast,
    t.colSuccess,
    t.colCount,
    ...(canWrite ? [t.colActions] : []),
  ];
  return (
    // A named region the keyboard can reach and scroll: without the actions column (an ADMIN, who only reads) nothing
    // inside takes the focus, and the columns on the right are out of reach otherwise (WCAG 2.1.1, 4.1.2)
    <div
      role="region"
      aria-labelledby={captionId}
      tabIndex={0}
      className={`${PANEL} ${SCROLL_X}`}
    >
      <table className="w-full min-w-176 text-left text-sm">
        <caption id={captionId} className="sr-only">
          {t.listLabel}
        </caption>
        <thead className="text-fg-muted">
          <tr className="border-b border-line">
            {columns.map((label, i) => (
              <th
                key={label}
                scope="col"
                className={`${i === 0 || (canWrite && i === columns.length - 1) ? 'px-4' : 'px-2'} py-2 font-medium`}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {feeds.map(feed => (
            <NewsFeedRow
              key={feed.id}
              feed={feed}
              canWrite={canWrite}
              busy={busyId === feed.id}
              locked={locked}
              confirming={confirming === feed.id}
              onToggle={() => onToggle(feed)}
              onUnregister={() => onUnregister(feed)}
              onConfirm={() => onConfirm(feed)}
              onCancel={onCancel}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

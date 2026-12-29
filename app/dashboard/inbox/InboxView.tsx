'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { restoreFocus, useRestoreFocus } from '@/app/lib/a11y/busy-action';
import { isCovered } from '@/app/lib/supply-chain/coverage';
import { BTN, PANEL, SELECT_INLINE, SKIP_LINK } from '../_shared/ui';
import { StoppedNotice } from '../StoppedNotice';
import { TeamScreenFrame } from '../TeamScreenFrame';
import { InboxList } from './InboxList';
import {
  groupItems,
  INBOX_FILTERS,
  matchesFilter,
  readFilter,
  type InboxFilter,
} from './grouping';
import { buildInbox } from './model';
import type { InboxData } from './useInbox';

/** The inbox screen. The data comes from useInbox (InboxContent); this component only renders it. */
export default function InboxView({
  data,
  showDone,
  onShowDoneChange,
  filter = 'all',
  onFilterChange,
}: {
  data: InboxData;
  showDone: boolean;
  onShowDoneChange: (show: boolean) => void;
  filter?: InboxFilter;
  /** Without it the filter is not offered */
  onFilterChange?: (filter: InboxFilter) => void;
}) {
  const { m } = useI18n();
  const t = m.inbox;
  const ids = useId();
  // The button keeps the focus while the next page is out (aria-disabled); when the last page came and the button
  // went, the focus moves to the status text (WCAG 2.4.3)
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  // Once a page came that the person asked for, say so (not for a reload that the screen did by itself). The text is where
  // the focus goes when the last page removes the button; it is not a live region, so the focus is the one way it is told
  const loadedRef = useRef<HTMLParagraphElement>(null);
  // (the number of rows when the person pressed the button: a request that the screen dropped, because it reloaded
  // meanwhile, added nothing and says nothing)
  const items = buildInbox(data.findings, data.incidents, {
    includeDone: showDone,
    workflow: data.workflow,
  });
  // The filter and the grouping are only about what is drawn: the counts below are of the rows that were read
  const shown = groupItems(items.filter(i => matchesFilter(i, filter)));
  const coverage = new Map(
    (data.projects ?? []).flatMap(p =>
      p.coverage ? [[p.id, p.coverage] as const] : []
    )
  );
  const uncovered = [...coverage.values()].filter(c => !isCovered(c)).length;
  // Problems of the CI setup that were there before the check began are not listed here (ADR-0028 section 5)
  const existing = (data.projects ?? []).reduce(
    (sum, p) => sum + (p.workflowExisting ?? 0),
    0
  );
  const existingNote = existing > 0 && (
    <p className="text-sm text-fg" data-testid="inbox-existing-workflow">
      {format(m.overview.existingWorkflow, { n: existing })}{' '}
      <Link
        href={
          data.teamId
            ? `/dashboard?team=${encodeURIComponent(data.teamId)}`
            : '/dashboard'
        }
        className="inline-flex min-h-6 items-center text-link underline underline-offset-2"
      >
        {t.existingWorkflowLink}
      </Link>
    </p>
  );
  const emptyFilterText = () => {
    if (
      filter === 'workflow' &&
      // (a check that read only a part is not a complete one, but it did find these)
      existing === 0 &&
      coverage.size > 0 &&
      [...coverage.values()].every(c => !c.workflowChecked)
    )
      return t.filterEmptyWorkflow;
    // The next pages hold dependency findings only: they add nothing to the other two filters
    return data.nextCursor !== null &&
      filter !== 'workflow' &&
      filter !== 'vendor'
      ? t.filterEmptyMore
      : t.filterEmpty;
  };
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [wasLoading, setWasLoading] = useState(false);
  // (the number of rows when the page came: the live text says that, and is not rewritten when rows go by themselves later)
  const [loaded, setLoaded] = useState<number | null>(null);
  const scope = `${data.teamId}|${showDone}`;
  const [seenScope, setSeenScope] = useState(scope);
  if (seenScope !== scope) {
    setSeenScope(scope);
    setAskedAt(null);
    setLoaded(null);
  }
  if (wasLoading !== data.loadingMore) {
    setWasLoading(data.loadingMore);
    if (data.loadingMore) setLoaded(null);
    else if (askedAt !== null) {
      setAskedAt(null);
      if (!data.loadMoreFailed && items.length > askedAt)
        setLoaded(items.length);
    }
  }
  // Rows that change by themselves later (one is acknowledged, a reload): the text no longer says what is there, so it goes
  // (it is neither rewritten with another count nor left with an old one)
  if (loaded !== null && !data.loadingMore && items.length !== loaded)
    setLoaded(null);
  useRestoreFocus(data.loadingMore, loadMoreRef, loadedRef);
  // The paragraph that has the focus can go by itself (rows changed, a reload, the next page is there again): the focus
  // is not left on the page then; it goes to the button when there is one, else to the page heading (WCAG 2.4.3)
  const holdsFocus = useRef(false);
  // (read when the paragraph goes: the button of that moment, not of the render that set the effect up)
  const currentButton = () => loadMoreRef.current;
  const paragraphShown =
    loaded !== null && !data.loadingMore && data.nextCursor === null;
  useEffect(() => {
    if (!paragraphShown) return;
    return () => {
      if (!holdsFocus.current) return;
      holdsFocus.current = false;
      restoreFocus(null, currentButton());
    };
  }, [paragraphShown]);

  return (
    <TeamScreenFrame
      title={t.title}
      description={t.description}
      loadingLabel={t.loading}
      noTeamsText={t.noTeams}
      testId="inbox"
      state={data.state}
      teams={data.teams}
      teamId={data.teamId}
      onTeamChange={data.selectTeam}
      onRetry={data.retry}
    >
      <StoppedNotice data={data} />
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {onFilterChange && (
          <div className="flex max-w-full items-center gap-2">
            <label
              htmlFor={`${ids}-filter`}
              className="shrink-0 text-sm text-fg-muted"
            >
              {t.filterLabel}
            </label>
            <select
              id={`${ids}-filter`}
              className={`${SELECT_INLINE} min-w-0 flex-1`}
              value={filter}
              onChange={e => onFilterChange(readFilter(e.target.value))}
            >
              {INBOX_FILTERS.map(f => (
                <option key={f} value={f}>
                  {t.filter[f]}
                </option>
              ))}
            </select>
          </div>
        )}
        <label className="flex min-h-6 items-center gap-2 text-sm text-fg-muted">
          <input
            type="checkbox"
            className="size-4 shrink-0"
            checked={showDone}
            onChange={e => onShowDoneChange(e.target.checked)}
          />
          {t.showDone}
        </label>
      </div>
      {data.workflowStopped && (
        <div
          role="status"
          data-testid="inbox-workflow-stopped"
          className={`${PANEL} space-y-1 p-4`}
        >
          <p className="text-sm font-medium text-fg">{t.workflowStopped}</p>
          <p className="text-sm text-fg-muted">{t.workflowStoppedHint}</p>
        </div>
      )}
      {data.workflowFailed && (
        <p
          role="status"
          data-testid="inbox-workflow-failed"
          className="text-sm text-danger"
        >
          {t.workflowLoadFailed}
        </p>
      )}
      {items.length === 0 ? (
        data.workflowFailed ? null : (
          <div data-testid="inbox-empty" className={`${PANEL} space-y-1 p-4`}>
            <p className="text-sm font-medium text-fg">
              {data.projectsFailed
                ? t.coverageFailed
                : data.projects?.length === 0
                  ? t.nothingChecked
                  : uncovered > 0
                    ? format(
                        existing > 0
                          ? m.overview.nothingNewButUncovered
                          : m.overview.clearButUncovered,
                        { n: uncovered }
                      )
                    : existing > 0
                      ? m.overview.nothingNew
                      : data.vendorWatchOff
                        ? m.overview.clearButVendorsOff
                        : t.empty}
            </p>
            {existingNote}
            {data.projects?.length === 0 && (
              <p>
                <Link
                  href="/dashboard/projects"
                  className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
                >
                  {t.nothingCheckedLink}
                </Link>
              </p>
            )}
            <p className="text-sm text-fg-muted">
              {data.vendorCheckOff ? t.emptyHintVendorsOff : t.emptyHint}
            </p>
          </div>
        )
      ) : shown.length === 0 ? (
        <div
          data-testid="inbox-filter-empty"
          className={`${PANEL} space-y-1 p-4 text-sm text-fg-muted`}
        >
          <p>{emptyFilterText()}</p>
          {filter === 'workflow' && existingNote}
        </div>
      ) : (
        <>
          {/* A long list (each row with its controls) before "Load more": a link past it (WCAG 2.4.1) */}
          {data.nextCursor !== null && (
            <a href="#inbox-after-list" className={SKIP_LINK}>
              {t.skipToLoadMore}
            </a>
          )}
          <InboxList
            items={shown}
            more={data.nextCursor !== null}
            coverage={coverage}
            teamId={data.teamId}
            onAcknowledge={data.acknowledge}
            onAcknowledgeFinding={data.acknowledgeFinding}
            headingLevel="h2"
          />
        </>
      )}
      {data.incidentsTruncated && (
        <p
          role="status"
          data-testid="inbox-incidents-truncated"
          className="text-sm text-fg-muted"
        >
          {data.incidentsIncludeDone
            ? format(t.truncatedIncidentsDone, { count: data.incidents.length })
            : t.truncatedIncidents}
        </p>
      )}
      {data.workflowTruncated && (
        <p className="text-sm text-fg-muted">
          {format(t.workflowTruncated, { count: data.workflow.length })}
        </p>
      )}
      {/* While the button stays (more pages) the count is told by the live region; when the last page removed the button the
          focus goes to a plain paragraph with it, and the focus is the one way it is told (no double reading) */}
      <div role="status" aria-live="polite">
        {data.loadingMore && (
          <p className="text-sm text-fg-muted">{t.loadingMore}</p>
        )}
        {loaded !== null && !data.loadingMore && data.nextCursor !== null && (
          <p className="text-sm text-fg-muted">
            {format(t.loadedMore, { count: loaded })}
          </p>
        )}
      </div>
      {loaded !== null && !data.loadingMore && data.nextCursor === null && (
        <p
          ref={loadedRef}
          tabIndex={-1}
          onFocus={() => (holdsFocus.current = true)}
          onBlur={e => {
            // the window losing the focus also blurs, but the paragraph stays the active element then
            if (document.activeElement !== e.currentTarget)
              holdsFocus.current = false;
          }}
          className="text-sm text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {format(t.loadedMore, { count: items.length })}
        </p>
      )}
      {data.loadMoreFailed && (
        <p role="alert" className="text-sm text-danger">
          {t.loadMoreFailed}
        </p>
      )}
      {data.nextCursor !== null && (
        // The target of the link before the list: the next Tab is "Load more"
        <div id="inbox-after-list" tabIndex={-1}>
          <button
            type="button"
            ref={loadMoreRef}
            className={BTN}
            aria-disabled={data.loadingMore || undefined}
            onClick={() => {
              if (data.loadingMore) return;
              setAskedAt(items.length);
              data.loadMore();
            }}
            data-testid="inbox-load-more"
          >
            {t.loadMore}
          </button>
        </div>
      )}
    </TeamScreenFrame>
  );
}

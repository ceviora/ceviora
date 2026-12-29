'use client';

import { useEffect, useId, useState } from 'react';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { RowsSkeleton } from '../_shared/shared';
import { BTN, PANEL } from '../_shared/ui';
import { useLoad } from '../useLoad';
import { InboxList } from '../inbox/InboxList';
import type { FindingAckResult } from '../inbox/api';
import { buildInbox, findingGroupKey, type FindingItem } from '../inbox/model';
import { findingsApi, type FindingsApi } from './findings-api';

/**
 * The findings of one project (the same rows and the same acknowledging as the inbox, narrowed to the project). Shown to
 * every member of the team, whether the project is fed by the GitHub App or by the CLI. An empty list is not written
 * as "no problem": the project may not have been checked yet.
 */
export default function FindingsPanel({
  teamId,
  projectId,
  api = findingsApi,
  onSettled,
  onAcknowledged,
  lastRead = false,
}: {
  teamId: string;
  projectId: string;
  api?: FindingsApi;
  /** The project is not being checked now: the counts are those of the lockfile that was read last */
  lastRead?: boolean;
  /** Called once the first read has finished (list or failure): the panel has taken its final height. */
  onSettled?: () => void;
  /** Called when a response was confirmed here: the version leaves this list and goes to the history. */
  onAcknowledged?: () => void;
}) {
  const { m } = useI18n();
  const t = m.projects.findings;
  const id = useId();
  const load = useLoad(
    signal => api.listProjectFindings(teamId, projectId, signal),
    [api, teamId, projectId]
  );
  const settled = load.state === 'ready' || load.state === 'error';
  useEffect(() => {
    if (settled) onSettled?.();
    // Only the transition into "settled" matters, not a new callback identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  // Pages read with "Load more" after the first, dropped when the first page is read again
  const [more, setMore] = useState<{
    findings: FindingItem[];
    nextCursor: string | null;
    from: unknown;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // The first page whose "Load more" failed: the failure is shown only while that page is the one on screen
  const [failedFrom, setFailedFrom] = useState<unknown>(null);

  const first = load.state === 'ready' ? load.data : null;
  const extra = more && more.from === first ? more : null;
  const findings = first
    ? dedupe([...first.findings, ...(extra?.findings ?? [])])
    : [];
  const nextCursor = extra ? extra.nextCursor : (first?.nextCursor ?? null);
  const moreFailed = first !== null && failedFrom === first;

  const loadMore = async () => {
    if (!first || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    setFailedFrom(null);
    const result = await api.listProjectFindings(
      teamId,
      projectId,
      undefined,
      nextCursor
    );
    setLoadingMore(false);
    // A page read for a first page that was read again since (after acknowledging) is dropped: from !== first
    if (!result.ok) return setFailedFrom(first);
    setMore({
      findings: [...(extra?.findings ?? []), ...result.data.findings],
      nextCursor: result.data.nextCursor,
      from: first,
    });
  };

  const acknowledge = async (findingId: string): Promise<FindingAckResult> => {
    const result = await api.acknowledgeFinding(teamId, findingId);
    if (result === 'ok') {
      load.reload();
      onAcknowledged?.();
    }
    return result;
  };

  return (
    <section
      id="findings"
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 space-y-3"
      data-testid="findings-panel"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg">
        {t.title}
      </h2>
      {load.state === 'loading' && (
        <RowsSkeleton rows={1} label={t.loading} testId="findings-loading" />
      )}
      {load.state === 'error' && (
        <div
          role="status"
          data-testid="findings-error"
          className={`${PANEL} flex flex-wrap items-center gap-x-3 gap-y-2 p-4`}
        >
          <p className="min-w-0 flex-1 text-sm text-fg">{t.failed}</p>
          <button type="button" onClick={load.retry} className={BTN}>
            {t.retry}
          </button>
        </div>
      )}
      {first && findings.length === 0 && (
        <p className="text-sm text-fg-muted" data-testid="findings-empty">
          {lastRead ? t.emptyLastRead : t.empty}
        </p>
      )}
      {first && findings.length > 0 && (
        <>
          <p className="text-sm text-fg-muted" data-testid="findings-count">
            {format(lastRead ? t.countLastRead : t.count, {
              malicious: first.counts.malicious,
              vulnerable: first.counts.vulnerable,
            })}
          </p>
          <InboxList
            items={buildInbox(findings, [])}
            teamId={teamId}
            onAcknowledgeFinding={acknowledge}
            headingLevel="h3"
            projectLinks={false}
          />
          {nextCursor && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={BTN}
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? m.inbox.loadingMore : m.inbox.loadMore}
              </button>
              <div role="status" aria-live="polite">
                {moreFailed && (
                  <p className="text-sm text-danger">
                    {m.inbox.loadMoreFailed}
                  </p>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** A version that moved between two reads could come twice (the key is the version, not the head row): keep the first. */
function dedupe(findings: FindingItem[]): FindingItem[] {
  const seen = new Set<string>();
  return findings.filter(f => {
    const key = findingGroupKey(f);
    return !seen.has(key) && seen.add(key) !== undefined;
  });
}

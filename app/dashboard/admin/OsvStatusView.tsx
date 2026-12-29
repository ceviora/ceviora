'use client';

import { useId } from 'react';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { PANEL, SCROLL_X } from '../_shared/ui';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { useLoad } from '../useLoad';
import { adminApi, type AdminApi } from './api';
import Gate from './Gate';
import type { OsvRun } from './model';

const BADGE_CLASS: Record<string, string> = {
  succeeded: 'border-success/50 text-success',
  partial: 'border-warning/50 text-warning',
  failed: 'border-danger/60 text-danger',
  running: 'border-line text-fg-muted',
  skipped: 'border-line text-fg-muted',
};
const DANGER_BADGE = 'border-danger/60 text-danger';

export default function OsvStatusView({
  api = adminApi,
  now = () => Date.now(),
}: {
  api?: AdminApi;
  /** Injected so the elapsed time is deterministic in tests */
  now?: () => number;
}) {
  return (
    <Gate access="admin" wide>
      <OsvBody api={api} now={now} />
    </Gate>
  );
}

function OsvBody({ api, now }: { api: AdminApi; now: () => number }) {
  const { m, locale } = useI18n();
  const captionId = useId();
  const t = m.admin.osv;
  const load = useLoad(signal => api.osvStatus(signal));
  const data = load.data;

  function ago(iso: string): string {
    const minutes = Math.max(
      0,
      Math.floor((now() - new Date(iso).getTime()) / 60_000)
    );
    if (minutes < 1) return t.ago.justNow;
    if (minutes < 60) return format(t.ago.minutes, { n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return format(t.ago.hours, { n: hours });
    return format(t.ago.days, { n: Math.floor(hours / 24) });
  }

  function limit(ms: number): string {
    const minutes = Math.round(ms / 60_000);
    return minutes % 60 === 0 && minutes >= 60
      ? format(t.limitHours, { n: minutes / 60 })
      : format(t.limitMinutes, { n: minutes });
  }

  const statusLabel = (status: string): string =>
    Object.hasOwn(t.status, status)
      ? t.status[status as keyof typeof t.status]
      : t.statusUnknown;

  // Re-match applies to a run that ended: a running or skipped run has nothing to re-match
  const rematch = (run: OsvRun): string =>
    run.status === 'running' || run.status === 'skipped'
      ? t.rematchNone
      : run.rematchedAt
        ? t.rematchDone
        : t.rematchPending;

  return (
    <>
      <header>
        <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
      </header>

      {load.state === 'loading' && (
        <RowsSkeleton label={t.loading} testId="osv-loading" />
      )}
      {load.state === 'error' && (
        <LoadError onRetry={load.retry} testId="osv-error" />
      )}

      {load.state === 'ready' && data && (
        <>
          <section aria-labelledby="osv-freshness" className="space-y-2">
            <h2 id="osv-freshness" className="text-base font-semibold text-fg">
              {t.freshnessTitle}
            </h2>
            {data.ecosystems.length === 0 ? (
              <p className="text-sm text-fg-muted">{t.freshnessEmpty}</p>
            ) : (
              <ul className={`${PANEL} divide-y divide-line`}>
                {data.ecosystems.map(e => {
                  // Judged at the screen's clock: the page may have been open for a while since the response
                  const stale =
                    !e.dataSyncedAt ||
                    now() - new Date(e.dataSyncedAt).getTime() >
                      data.staleAfterMs;
                  return (
                    <li key={e.ecosystem} className="p-4">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
                        {e.ecosystem}
                        {stale && (
                          <span
                            className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${DANGER_BADGE}`}
                          >
                            {e.dataSyncedAt ? t.badgeStale : t.badgeNever}
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 text-sm text-fg-muted">
                        {e.dataSyncedAt
                          ? format(t.lastSucceeded, {
                              time:
                                formatDateTime(e.dataSyncedAt, locale) ?? '',
                              ago: ago(e.dataSyncedAt),
                            })
                          : t.neverSucceeded}
                      </p>
                      {stale && e.dataSyncedAt && (
                        <p className="text-sm text-danger">
                          {format(t.staleNote, {
                            limit: limit(data.staleAfterMs),
                          })}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section aria-labelledby="osv-runs" className="space-y-2">
            <h2 id="osv-runs" className="text-base font-semibold text-fg">
              {t.runsTitle}
            </h2>
            {data.runs.length === 0 ? (
              <p className="text-sm text-fg-muted">{t.runsEmpty}</p>
            ) : (
              // Wider than a phone: the box scrolls sideways, so it is a named region the keyboard can reach and scroll
              // (nothing inside it takes the focus) (WCAG 2.1.1, 4.1.2), as the other tables are
              <div
                role="region"
                aria-labelledby={captionId}
                tabIndex={0}
                className={`${PANEL} ${SCROLL_X}`}
              >
                <table className="w-full min-w-160 text-left text-sm">
                  <caption id={captionId} className="sr-only">
                    {t.runsTitle}
                  </caption>
                  <thead className="text-fg-muted">
                    <tr className="border-b border-line">
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colEcosystem}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colStatus}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colStarted}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colFinished}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 text-right font-medium"
                      >
                        {t.colAdvisories}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 text-right font-medium"
                      >
                        {t.colSkipped}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colRematch}
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap p-3 font-medium"
                      >
                        {t.colError}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line text-fg">
                    {data.runs.map(run => (
                      <tr key={run.id}>
                        <td className="p-3">{run.ecosystem}</td>
                        <td className="p-3">
                          <span
                            className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${
                              BADGE_CLASS[run.status] ?? BADGE_CLASS['skipped']
                            }`}
                          >
                            {statusLabel(run.status)}
                          </span>
                        </td>
                        <td className="whitespace-nowrap p-3 tabular-nums">
                          {formatDateTime(run.startedAt, locale)}
                        </td>
                        <td className="whitespace-nowrap p-3 tabular-nums">
                          {formatDateTime(run.finishedAt, locale) ??
                            t.notFinished}
                        </td>
                        <td className="p-3 text-right tabular-nums">
                          {run.advisoryCount}
                        </td>
                        <td className="p-3 text-right tabular-nums">
                          {run.skippedCount}
                        </td>
                        <td className="whitespace-nowrap p-3">
                          {rematch(run)}
                        </td>
                        <td className="max-w-xs break-words p-3 text-fg-muted">
                          {run.errorRedacted ? t.errorRedacted : run.error}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}

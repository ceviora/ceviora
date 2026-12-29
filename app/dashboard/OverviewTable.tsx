'use client';

import { useId } from 'react';
import Link from 'next/link';
import { SourceLinks } from '@/app/components/SourceLinks';
import { useDemoMode } from '@/app/lib/demo-mode-context';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { SCROLL_X, TD, TH } from './_shared/ui';
import {
  BADGE,
  ICON,
  SeverityBadge,
  WorkflowSeverityBadge,
} from './inbox/InboxList';
import {
  category,
  findingAdvisories,
  headSeverity,
  isDone,
  type InboxItem,
} from './inbox/model';

import { ruleTranslation } from './workflow-rule-copy';

/** The severity label of a row: a vulnerable version with a known current severity only. */
const labelledSeverity = (item: InboxItem): 1 | 2 | 3 | 4 | null =>
  item.kind === 'finding' && category(item) === 'vulnerable'
    ? headSeverity(item.finding)
    : null;

/** Whether a labelled row's severity comes from an advisory whose rank Ceviora computed from CVSS. */
const fromCvss = (item: InboxItem): boolean =>
  item.kind === 'finding' &&
  labelledSeverity(item) !== null &&
  findingAdvisories(item.finding).advisories.some(
    a => !a.withdrawn && !a.isMalicious && a.severitySource === 'cvss'
  );

const LINK = 'text-link underline underline-offset-2';

/** The most urgent items as a table: kind, package / subject, project, detected at. One row per item. */
export function OverviewTable({
  items,
  teamId,
}: {
  items: InboxItem[];
  teamId: string | null;
}) {
  const { m, locale } = useI18n();
  const demo = useDemoMode();
  const t = m.inbox;
  const o = m.overview;
  const captionId = useId();

  const cells = (item: InboxItem) => {
    if (item.kind === 'finding') {
      const f = item.finding;
      return {
        subject: (
          <Link
            href={`/dashboard/projects/${encodeURIComponent(f.project.id)}`}
            className={`${LINK} break-all font-mono`}
          >
            {format(t.findingTitle, { name: f.name, version: f.version })}
          </Link>
        ),
        note: f.ecosystem,
        project: f.project.name,
      };
    }
    if (item.kind === 'workflow') {
      const w = item.workflow;
      const ja = ruleTranslation(m, w.rule, w);
      return {
        subject: (
          <Link
            href={`/dashboard/projects/${encodeURIComponent(w.project.id)}`}
            className={LINK}
          >
            {ja.title ? (
              <span>{ja.title}</span>
            ) : (
              <span lang="en">{w.title}</span>
            )}
          </Link>
        ),
        note: `${w.path}${w.line !== null ? `:${w.line}` : ''}`,
        project: w.project.name,
      };
    }
    const i = item.incident;
    return {
      subject: teamId ? (
        <Link
          href={`/dashboard/vendors?team=${encodeURIComponent(teamId)}&incident=${encodeURIComponent(i.id)}`}
          className={LINK}
        >
          {i.title}
        </Link>
      ) : (
        <span>{i.title}</span>
      ),
      note: i.vendor.displayName,
      project: null,
    };
  };

  return (
    <div
      role="region"
      aria-labelledby={captionId}
      tabIndex={0}
      className={`${SCROLL_X} border-y border-line`}
    >
      <table className="w-full border-collapse sm:min-w-[36rem]">
        <caption id={captionId} className="sr-only">
          {o.topTitle}
        </caption>
        <thead className="bg-raised">
          <tr className="border-b border-line">
            <th scope="col" className={TH}>
              {o.colKind}
            </th>
            <th scope="col" className={TH}>
              {o.colSubject}
            </th>
            <th scope="col" className={`${TH} hidden sm:table-cell`}>
              {o.colProject}
            </th>
            <th scope="col" className={`${TH} hidden sm:table-cell`}>
              {o.colDate}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line" data-testid="inbox-list">
          {items.map(item => {
            const c = category(item);
            const Icon = ICON[c];
            const c4 = cells(item);
            return (
              <tr key={item.key} data-testid="inbox-item" data-kind={c}>
                <td className={`${TD} sm:whitespace-nowrap`}>
                  <span className="inline-flex flex-wrap items-center gap-1">
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium ${BADGE[c]}`}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {t.kind[c]}
                    </span>
                    {item.kind === 'finding' && c === 'vulnerable' && (
                      <SeverityBadge rank={headSeverity(item.finding)} />
                    )}
                    {item.kind === 'workflow' && (
                      <WorkflowSeverityBadge
                        severity={item.workflow.severity}
                      />
                    )}
                    {isDone(item) && (
                      <span className="text-xs text-fg-muted">{t.done}</span>
                    )}
                  </span>
                </td>
                <td className={`${TD} min-w-0 break-words text-fg`}>
                  {c4.subject}
                  <span className="mt-0.5 block break-all text-xs text-fg-muted">
                    {c4.note}
                  </span>
                  <span className="mt-0.5 block text-xs text-fg-muted sm:hidden">
                    {[c4.project, formatDateTime(item.at, locale)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </td>
                <td className={`${TD} hidden text-fg sm:table-cell`}>
                  {c4.project ?? '—'}
                </td>
                <td
                  className={`${TD} hidden whitespace-nowrap tabular-nums text-fg-muted sm:table-cell`}
                >
                  <time dateTime={item.at}>
                    {formatDateTime(item.at, locale) ?? ''}
                  </time>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {/* nothing to say in the demo about a source that is not there: then no paragraph at all */}
      {items.some(item => labelledSeverity(item) !== null) &&
        (!demo || items.some(fromCvss)) && (
          <p
            className="break-words px-1 pt-2 text-xs text-fg-muted"
            data-testid="advisory-attribution"
          >
            {!demo && <SourceLinks text={t.advisoryDataAttribution} />}
            {items.some(fromCvss) && (
              <>
                {' '}
                <span
                  lang={locale === 'en' ? undefined : 'en'}
                  data-testid="cvss-attribution"
                >
                  {t.cvssAttribution}
                </span>
              </>
            )}
          </p>
        )}
    </div>
  );
}

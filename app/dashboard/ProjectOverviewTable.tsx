'use client';

import { useId, type ReactNode } from 'react';
import Link from 'next/link';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { isCovered } from '@/app/lib/supply-chain/coverage';
import { CoverageText } from './_shared/coverage-text';
import { BTN, SCROLL_X, TD, TH } from './_shared/ui';
import { ICON } from './inbox/InboxList';
import {
  otherCategories,
  type ProjectRow,
  workflowUnchecked,
  type ProjectUrgency,
} from './inbox/project-rows';

const LINK = 'text-link underline underline-offset-2';
/** Rows shown at most: the rows are sorted by urgency, so the cut ones are the least urgent. */
export const MAX_PROJECT_ROWS = 20;

const projectHref = (
  id: string,
  anchor: 'findings' | 'dependencies' | 'workflow' | 'project-coverage'
) => `/dashboard/projects/${encodeURIComponent(id)}#${anchor}`;
const ANCHOR = {
  malicious: 'findings',
  vulnerable: 'findings',
  workflow: 'workflow',
  workflowExisting: 'workflow',
} as const;

/**
 * One row per project: counts by kind (a count above 0 is a link to the place where it is handled and has the colour
 * of its danger; 0 is muted) and the next step of the most urgent kind, which is a link too.
 */
export function ProjectOverviewTable({ rows }: { rows: ProjectRow[] }) {
  const { m } = useI18n();
  const o = m.overview;
  const captionId = useId();
  const shown = rows.slice(0, MAX_PROJECT_ROWS);

  const count = (
    row: ProjectRow,
    kind: 'malicious' | 'vulnerable' | 'workflow'
  ) => {
    // The column is all that is open: what is new (in the inbox) and what was there when the check began
    const existing = kind === 'workflow' ? (row.workflowExisting ?? 0) : 0;
    const n = row[kind] + existing;
    const label =
      kind === 'malicious'
        ? o.colMalicious
        : kind === 'vulnerable'
          ? o.colVulnerable
          : o.colWorkflow;
    // 0 of something nobody looked at is not a 0
    const unknown =
      kind === 'workflow'
        ? n === 0 &&
          (row.workflowFailed || row.coverage?.workflowChecked === false)
        : n === 0 && !isCovered(row.coverage);
    const text = unknown
      ? kind === 'workflow' && row.workflowFailed
        ? '—' // the read failed: the screen says so above
        : o.notChecked
      : kind === 'workflow' &&
          (row.workflowMore || row.workflowFailed) &&
          (n > 0 || row.malicious + row.vulnerable > 0)
        ? // the list was cut: 0 means none among the findings read. A row with nothing else to do says "CI not checked"
          // in its next step instead
          `${n}+`
        : `${n}`;
    const tone =
      n === 0
        ? 'text-fg-muted'
        : kind === 'malicious'
          ? 'text-danger'
          : 'text-warning';
    // One box for the link and for the plain number: both are 24px (WCAG 2.5.8) and right-aligned, so 34, 6 and 0 end
    // on the same edge. -my-0.5 keeps the 24px box from making the row taller than the name beside it
    const cls = `-my-0.5 inline-flex min-h-6 min-w-6 items-center justify-end font-semibold tabular-nums ${tone}`;
    // 0 (or unknown) is not a link: there is nothing to open (a project without a repository has no workflow panel)
    if (n === 0)
      return (
        <span
          className={
            unknown
              ? '-my-0.5 inline-flex min-h-6 items-center whitespace-nowrap text-xs text-fg-muted'
              : cls
          }
        >
          {text}
        </span>
      );
    return (
      <Link
        href={projectHref(row.id, ANCHOR[kind])}
        aria-label={format(o.countLink, {
          project: row.name,
          label,
          count: text,
        })}
        className={`${cls} underline underline-offset-2`}
      >
        {text}
      </Link>
    );
  };

  /** The way to the list of what is checked, with its number: "no problem" alone does not say that anything was read. */
  const dependencies = (row: ProjectRow): ReactNode =>
    row.dependencyCount === undefined ? null : row.dependencyCount === null ? (
      <span className="inline-flex min-h-6 items-center text-xs text-fg-muted">
        {o.notChecked}
      </span>
    ) : (
      <Link
        href={projectHref(row.id, 'dependencies')}
        aria-label={format(o.dependenciesLink, {
          project: row.name,
          count: row.dependencyCount,
        })}
        // One width for every row, whatever the count (up to 5 digits fit)
        className={`${BTN} min-w-40 whitespace-nowrap tabular-nums`}
      >
        {format(o.dependenciesButton, { count: row.dependencyCount })}
      </Link>
    );

  const next = (row: ProjectRow): ReactNode => {
    const u: ProjectUrgency = row.urgency;
    const uncovered = !isCovered(row.coverage) && (
      <CoverageText coverage={row.coverage} />
    );
    // Updating a version does not clear anything while the project is not synced: first whether to keep it. What a
    // compromised version asks for (the secrets) stays urgent all the same
    if (row.coverage?.stopped && u !== 'malicious')
      return (
        <>
          <Link
            href={projectHref(row.id, 'project-coverage')}
            className={`${LINK} inline-flex min-h-6 items-center`}
          >
            {o.next.stopped}
          </Link>
          <span className="mt-0.5 block text-xs">{uncovered}</span>
        </>
      );
    if (u === 'clear' && uncovered) return uncovered;
    if (u === 'clear' && workflowUnchecked(row))
      return <span className="text-fg-muted">{o.next.clearUnchecked}</span>;
    if (u === 'clear')
      return (
        <span className="inline-flex items-center gap-1.5 text-fg-muted">
          <CheckCircleIcon className="size-4 text-success" aria-hidden="true" />
          {o.next.clear}
        </span>
      );
    const Icon = ICON[u === 'workflowExisting' ? 'workflow' : u];
    const also = otherCategories(row).map(
      c =>
        `${o.alsoLabel[c]} ${row[c]}${c === 'workflow' && row.workflowMore ? '+' : ''}`
    );
    return (
      <>
        <Link
          href={projectHref(row.id, ANCHOR[u])}
          className={`${LINK} inline-flex items-center gap-1.5 font-medium`}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {u === 'workflowExisting'
            ? format(o.next.workflowExisting, {
                count: row.workflowExisting ?? 0,
              })
            : o.next[u]}
        </Link>
        {also.length > 0 && (
          <span className="mt-0.5 block text-xs text-fg-muted">
            {format(o.nextAlso, { items: also.join(' / ') })}
          </span>
        )}
        {uncovered && <span className="mt-0.5 block text-xs">{uncovered}</span>}
      </>
    );
  };

  return (
    <div className="space-y-2">
      {/* The order, on screen and outside the scroll region so it wraps at any width; the caption says it to a screen
          reader as the table's name, so this copy is hidden from it */}
      <p
        className="break-words px-1 text-xs text-fg-muted"
        aria-hidden="true"
        data-testid="project-overview-order"
      >
        {o.projectsOrder}
      </p>
      <div
        role="region"
        aria-labelledby={captionId}
        tabIndex={0}
        className={SCROLL_X}
      >
        {/* Japanese wraps between phrases, not inside a word (バージョ / ン). A browser without auto-phrase ignores it and
            still balances the lines */}
        <table
          className="w-full border-collapse text-balance [word-break:auto-phrase] sm:min-w-[44rem]"
          data-testid="project-overview-table"
        >
          <caption id={captionId} className="sr-only">
            {o.projectsCaption}
          </caption>
          <thead className="bg-raised">
            <tr className="border-b border-line">
              <th scope="col" className={TH}>
                {o.colProject}
              </th>
              <th
                scope="col"
                className={`${TH} hidden text-right sm:table-cell`}
              >
                {o.colMalicious}
              </th>
              <th
                scope="col"
                className={`${TH} hidden text-right sm:table-cell`}
              >
                {o.colVulnerable}
              </th>
              <th
                scope="col"
                className={`${TH} hidden text-right sm:table-cell`}
              >
                {o.colWorkflow}
                <span className="block font-normal">{o.colWorkflowScope}</span>
              </th>
              <th scope="col" className={`${TH} hidden sm:table-cell`}>
                {o.colDependencies}
              </th>
              <th scope="col" className={TH}>
                {o.colNext}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {shown.map(row => (
              <tr
                key={row.id}
                data-testid="project-overview-row"
                data-urgency={row.urgency}
              >
                <th
                  scope="row"
                  className={`${TD} break-words text-left font-medium text-fg`}
                >
                  <Link
                    href={`/dashboard/projects/${encodeURIComponent(row.id)}`}
                    className={LINK}
                  >
                    {row.name}
                  </Link>
                </th>
                <td className={`${TD} hidden text-right sm:table-cell`}>
                  {count(row, 'malicious')}
                </td>
                <td className={`${TD} hidden text-right sm:table-cell`}>
                  {count(row, 'vulnerable')}
                </td>
                <td className={`${TD} hidden text-right sm:table-cell`}>
                  {count(row, 'workflow')}
                </td>
                <td className={`${TD} hidden sm:table-cell`}>
                  {dependencies(row)}
                </td>
                <td className={`${TD} text-fg`}>
                  {next(row)}
                  {/* Not in the row header: a screen reader repeats that for every cell */}
                  <CountsLine row={row} />
                  {/* (the column is not shown on a narrow screen) */}
                  {typeof row.dependencyCount === 'number' && (
                    <span className="mt-2 block sm:hidden">
                      {dependencies(row)}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <Link
          href="/dashboard/projects"
          className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
        >
          {format(o.projectsMore, { n: rows.length - shown.length })}
        </Link>
      )}
    </div>
  );
}

/** The counts of a row in one line, for a narrow screen where their columns are not shown. */
function CountsLine({ row }: { row: ProjectRow }) {
  const { m } = useI18n();
  const o = m.overview;
  const uncovered = !isCovered(row.coverage);
  const parts = (['malicious', 'vulnerable', 'workflow'] as const).map(kind => {
    const n =
      row[kind] + (kind === 'workflow' ? (row.workflowExisting ?? 0) : 0);
    const unknown =
      n === 0 && (kind === 'workflow' ? workflowUnchecked(row) : uncovered);
    return {
      kind,
      n,
      label: o.alsoLabel[kind],
      value: unknown
        ? o.notChecked
        : `${n}${kind === 'workflow' && (row.workflowMore || row.workflowFailed) ? '+' : ''}`,
    };
  });
  return (
    <span
      className="mt-1 flex flex-wrap gap-x-3 text-xs font-normal text-fg-muted sm:hidden"
      data-testid="project-overview-counts"
    >
      {parts.map(p => (
        <span key={p.kind}>
          {p.label}{' '}
          <span
            className={
              p.n === 0
                ? ''
                : `font-semibold ${p.kind === 'malicious' ? 'text-danger' : 'text-warning'}`
            }
          >
            {p.value}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * SaaS vendor breaches belong to the team, not to a project: one row of their own under the table, with the count of
 * confirmed and suspected ones and the next step (a link to the vendors screen of the team).
 */
export function VendorBreachRow({
  teamId,
  confirmed,
  suspected,
  more = false,
  none = false,
  off = false,
  separated = false,
}: {
  teamId: string | null;
  confirmed: number;
  suspected: number;
  /** The incident list was cut: the counts are what was read, so they are shown as "n+" */
  more?: boolean;
  /** The team picked no vendor: nothing is watched, so there is no "nothing to do" */
  none?: boolean;
  /** The check does not run in this environment: a 0 is not "nothing happened" */
  off?: boolean;
  /** A table is above: draw the rule between them (the section draws none of its own) */
  separated?: boolean;
}) {
  const { m } = useI18n();
  const o = m.overview;
  const id = useId();
  const href = teamId
    ? `/dashboard/vendors?team=${encodeURIComponent(teamId)}`
    : '/dashboard/vendors';
  const step =
    confirmed > 0
      ? o.vendorsNext.confirmed
      : suspected > 0
        ? o.vendorsNext.suspected
        : o.vendorsNext.clear;
  const tone = (n: number, color: string) =>
    n > 0
      ? `font-semibold tabular-nums ${color}`
      : 'tabular-nums text-fg-muted';
  return (
    <section
      aria-labelledby={id}
      data-testid="overview-vendors"
      className={`flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2 text-sm ${separated ? 'border-t border-line' : ''}`}
    >
      <h3 id={id} className="font-medium text-fg">
        {o.vendorsTitle}
      </h3>
      <span className={tone(confirmed, 'text-danger')}>
        {format(o.vendorsConfirmed, { n: `${confirmed}${more ? '+' : ''}` })}
      </span>
      <span className={tone(suspected, 'text-warning')}>
        {format(o.vendorsSuspected, { n: `${suspected}${more ? '+' : ''}` })}
      </span>
      {confirmed + suspected > 0 ? (
        <Link
          href={href}
          className="inline-flex min-h-6 items-center gap-1.5 font-medium text-link underline underline-offset-2"
        >
          {step}
        </Link>
      ) : none ? (
        <span className="text-fg-muted">{o.vendorsNext.none}</span>
      ) : off ? (
        <span className="text-fg" data-testid="vendors-not-checked">
          {o.notChecked}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1.5 text-fg-muted">
          <CheckCircleIcon className="size-4 text-success" aria-hidden="true" />
          {step}
        </span>
      )}
    </section>
  );
}

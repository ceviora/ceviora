'use client';

import { useId } from 'react';
import Link from 'next/link';
import {
  ArrowRightIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { isCovered } from '@/app/lib/supply-chain/coverage';
import { BTN_PRIMARY, PANEL } from './_shared/ui';
import { StoppedNotice } from './StoppedNotice';
import { TeamScreenFrame } from './TeamScreenFrame';
import { OverviewTable } from './OverviewTable';
import { ProjectOverviewTable, VendorBreachRow } from './ProjectOverviewTable';
import { buildProjectRows, countByProject } from './inbox/project-rows';
import { buildInbox, countInbox, type InboxCounts } from './inbox/model';
import type { InboxFilter } from './inbox/grouping';
import type { InboxData } from './inbox/useInbox';

const TOP = 5;
const TILES = [
  ['malicious', 'text-danger'],
  ['vendorConfirmed', 'text-danger'],
  ['vulnerable', 'text-warning'],
  ['workflow', 'text-warning'],
  ['vendorSuspected', 'text-fg'],
] as const satisfies readonly [keyof Omit<InboxCounts, 'total'>, string][];

/** The filter of the inbox that a count opens. */
const KPI_FILTER = {
  malicious: 'malicious',
  vendorConfirmed: 'vendor',
  vulnerable: 'vulnerable',
  workflow: 'workflow',
  vendorSuspected: 'vendor',
} as const satisfies Record<(typeof TILES)[number][0], InboxFilter>;

/** The overview: counts of what needs action, the most urgent items, and first steps for a team that is not set up. */
export default function OverviewView({
  data,
  githubConfigured = false,
}: {
  data: InboxData;
  /** The GitHub App is set up in this environment: "Connect GitHub" is the first way in, the CLI the second */
  githubConfigured?: boolean;
}) {
  const { m } = useI18n();
  const t = m.overview;
  const ids = useId();
  const items = buildInbox(data.findings, data.incidents, {
    workflow: data.workflow,
  });
  const counts = countInbox(items, data.findingCounts);
  // The per-project table needs the project list or the server's per-project counts; without either it is left out
  // An older server sends no per-project counts: count the findings that were read (needs the project list)
  // (not when the list was cut: counts from a part of the findings would read as final)
  const oldServerCut = data.byProject == null && data.truncated;
  const byProject =
    data.byProject ??
    (data.projects && !oldServerCut ? countByProject(data.findings) : []);
  const projectRows =
    !oldServerCut && (data.projects || byProject.length > 0)
      ? buildProjectRows({
          projects: data.projects ?? null,
          byProject,
          workflow: data.workflow,
          workflowTruncated: data.workflowTruncated ?? false,
          workflowFailed: data.workflowFailed,
          findings: data.findings,
        })
      : [];
  const uncovered = projectRows.filter(r => !isCovered(r.coverage)).length;
  // Problems of the CI setup that were there before: not new, so not in the inbox, but no all-clear either
  const existing = projectRows.reduce(
    (sum, r) => sum + (r.workflowExisting ?? 0),
    0
  );
  // No project's CI settings are looked at: a 0 here would say they were
  const workflowUnknown =
    !counts.workflow &&
    (projectRows.length > 0 || data.setup?.projects === 0) &&
    projectRows.every(r => r.coverage?.workflowChecked === false);
  // The same for a vendor count of 0 while nothing looks for breaches
  const unknown = (key: (typeof TILES)[number][0]) =>
    key === 'workflow'
      ? workflowUnknown
      : (key === 'vendorConfirmed' || key === 'vendorSuspected') &&
        data.vendorWatchOff === true &&
        !counts[key];
  const inboxHref = data.teamId
    ? `/dashboard/inbox?team=${encodeURIComponent(data.teamId)}`
    : '/dashboard/inbox';

  return (
    <TeamScreenFrame
      title={t.title}
      description={t.description}
      loadingLabel={t.loading}
      noTeamsText={t.noTeams}
      testId="overview"
      state={data.state}
      teams={data.teams}
      teamId={data.teamId}
      onTeamChange={data.selectTeam}
      onRetry={data.retry}
    >
      <StoppedNotice data={data} />
      {/* One rule between the blocks, drawn by this wrapper (divide-y), not by each block: blocks that are absent
          (no setup once the team is set up, no project table) leave no double line behind */}
      <div className="divide-y divide-line border-y border-line">
        <section aria-label={t.kpiLabel} className="py-2">
          <ul className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
            {TILES.map(([key, color]) => (
              <li key={key} className="flex items-baseline gap-2">
                <Link
                  href={`${inboxHref}${data.teamId ? '&' : '?'}kind=${KPI_FILTER[key]}`}
                  data-testid={`kpi-${key}`}
                  title={t.kpiHint[key]}
                  aria-describedby={`${ids}-hint-${key}`}
                  className="inline-flex min-h-6 items-baseline gap-1.5 text-fg-muted hover:text-fg"
                >
                  <span>{t.kpi[key]}</span>{' '}
                  <span
                    className={`font-semibold tabular-nums ${(counts[key] ?? 0) > 0 ? color : 'text-fg'}`}
                  >
                    {unknown(key) ? (
                      <span className="font-normal text-fg-muted">
                        {t.notChecked}
                      </span>
                    ) : (
                      (counts[key] ?? 0)
                    )}
                    {data.incidentsTruncated &&
                    !unknown(key) &&
                    (key === 'vendorConfirmed' || key === 'vendorSuspected')
                      ? '+'
                      : ''}
                  </span>
                </Link>
                <span id={`${ids}-hint-${key}`} className="sr-only">
                  {t.kpiHint[key]}
                </span>
              </li>
            ))}
          </ul>
        </section>

        {data.setup &&
          (data.setup.projects === 0 || data.setup.vendors === 0) && (
            <section
              aria-labelledby={`${ids}-setup`}
              data-testid="overview-setup"
              className="space-y-3 py-4"
            >
              <h2 id={`${ids}-setup`} className="text-sm font-semibold text-fg">
                {t.setupTitle}
              </h2>
              <ul className="space-y-3">
                {data.setup.projects === 0 && (
                  <li className="space-y-3">
                    {githubConfigured && (
                      <div className="space-y-1" data-testid="setup-github">
                        <p className="text-sm text-fg">{t.setupGithub}</p>
                        <Link
                          href={
                            data.teamId
                              ? `/dashboard/settings/github?team=${encodeURIComponent(data.teamId)}`
                              : '/dashboard/settings/github'
                          }
                          className={BTN_PRIMARY}
                        >
                          {t.setupGithubLink}
                        </Link>
                      </div>
                    )}
                    <div className="space-y-1">
                      <p className="text-sm text-fg">
                        {githubConfigured ? t.setupCliAlt : t.setupProjects}
                      </p>
                      <Link
                        href="/dashboard/projects"
                        className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
                      >
                        {t.setupProjectsLink}
                      </Link>
                    </div>
                  </li>
                )}
                {data.setup.vendors === 0 && (
                  <li className="space-y-1">
                    <p className="text-sm text-fg">
                      {data.vendorCheckOff ? t.setupVendorsOff : t.setupVendors}
                    </p>
                    <Link
                      href="/dashboard/vendors"
                      className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
                    >
                      {t.setupVendorsLink}
                    </Link>
                  </li>
                )}
              </ul>
            </section>
          )}

        {(projectRows.length > 0 || data.projects) && (
          <section
            aria-labelledby={`${ids}-projects`}
            data-testid="overview-projects"
            className="space-y-3 py-4"
          >
            <h2
              id={`${ids}-projects`}
              className="text-sm font-semibold text-fg"
            >
              {t.projectsTitle}
            </h2>
            {projectRows.length > 0 && (
              <ProjectOverviewTable rows={projectRows} />
            )}
            <VendorBreachRow
              teamId={data.teamId}
              confirmed={counts.vendorConfirmed}
              suspected={counts.vendorSuspected}
              more={data.incidentsTruncated}
              none={data.setup?.vendors === 0}
              off={data.vendorWatchOff === true}
              separated={projectRows.length > 0}
            />
          </section>
        )}
      </div>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 id={`${ids}-top`} className="text-sm font-semibold text-fg">
            {t.topTitle}
          </h2>
          {counts.total > 0 && (
            <Link
              href={inboxHref}
              className="inline-flex items-center gap-1 text-sm text-link"
            >
              {t.seeAll}
              <ArrowRightIcon className="size-4" aria-hidden="true" />
            </Link>
          )}
        </div>
        {data.workflowFailed && (
          <p
            role="status"
            data-testid="overview-workflow-failed"
            className="text-sm text-danger"
          >
            {m.inbox.workflowLoadFailed}
          </p>
        )}
        {counts.total === 0 ? (
          data.workflowFailed ? null : (
            <p
              data-testid="overview-clear"
              className={`${PANEL} flex items-center gap-2 py-4 text-sm text-fg`}
            >
              {data.setup?.projects === 0 ? (
                // Nothing is looked at yet: no icon and no all-clear, the first steps are above
                t.nothingChecked
              ) : data.projectsFailed || uncovered > 0 ? (
                <>
                  <ExclamationTriangleIcon
                    className="size-4 shrink-0 text-warning"
                    aria-hidden="true"
                  />
                  {data.projectsFailed
                    ? m.inbox.coverageFailed
                    : format(
                        existing > 0
                          ? t.nothingNewButUncovered
                          : t.clearButUncovered,
                        { n: uncovered }
                      )}
                  {existing > 0 &&
                    ` ${format(t.existingWorkflow, { n: existing })}`}
                </>
              ) : data.vendorWatchOff ? (
                // The dependencies are fine; the vendors are not looked at: no all-clear
                `${t.clearButVendorsOff}${existing > 0 ? ` ${format(t.existingWorkflow, { n: existing })}` : ''}`
              ) : existing > 0 ? (
                `${t.nothingNew} ${format(t.existingWorkflow, { n: existing })}`
              ) : (
                <>
                  <CheckCircleIcon
                    className="size-4 text-success"
                    aria-hidden="true"
                  />
                  {t.allClear}
                </>
              )}
            </p>
          )
        ) : (
          <OverviewTable items={items.slice(0, TOP)} teamId={data.teamId} />
        )}
      </section>
    </TeamScreenFrame>
  );
}

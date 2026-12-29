'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { arrivalFocusRef } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { formatDate, formatDateTime } from '@/app/lib/i18n/format';
import { format } from '@/app/lib/i18n/messages';
import { isCovered, type StoppedSync } from '@/app/lib/supply-chain/coverage';
import { CoverageText } from '../_shared/coverage-text';
import { Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/react';
import { ChevronLeftIcon } from '@heroicons/react/16/solid';
import type { ProjectsApi } from './api';
import DependenciesPanel from './DependenciesPanel';
import type { DependenciesApi } from './dependencies-api';
import FindingsPanel from './FindingsPanel';
import type { FindingsApi } from './findings-api';
import HistoryPanel from './HistoryPanel';
import type { HistoryApi } from './history-api';
import SettingsPanel from './SettingsPanel';
import SetupPanel from './SetupPanel';
import TokensPanel from './TokensPanel';
import WorkflowPanel from './WorkflowPanel';
import type { WorkflowApi } from './workflow-api';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { PANEL, SCROLL_X, SKIP_LINK } from '../_shared/ui';
import { isManager, type TeamRole } from '../_shared/team';
import { roleLabel, type ProjectSummary } from './model';

export interface ProjectDetailViewProps {
  state: 'loading' | 'error' | 'notfound' | 'ready';
  project: ProjectSummary | null;
  role: TeamRole | null;
  onRetry?: () => void;
  onDeleted: () => void;
  api?: Pick<
    ProjectsApi,
    'listTokens' | 'issueToken' | 'revokeToken' | 'deleteProject'
  >;
  now?: Date;
  /** The workflow panel's call (replaced in tests). The panel is rendered only for a project the GitHub App feeds. */
  workflowApi?: WorkflowApi;
  /** The findings section's calls (replaced in tests). The section is rendered for every project and every role. */
  findingsApi?: FindingsApi;
  /** The history section's call (replaced in tests). The section is rendered for every project and every role. */
  historyApi?: HistoryApi;
  /** The dependency list's call (replaced in tests). The list is rendered for every project and every role. */
  dependenciesApi?: DependenciesApi;
}

const TAB =
  'min-h-9 rounded-md px-3 text-sm font-medium text-fg-muted data-[selected]:bg-raised data-[selected]:text-fg hover:text-fg';

function BackLink({ disabled = false }: { disabled?: boolean }) {
  const { m } = useI18n();
  // Leaving while a token is being issued would lose its plaintext (the response is the only copy)
  if (disabled)
    return (
      <span
        aria-disabled="true"
        className="inline-flex min-h-6 items-center gap-1 text-sm text-fg-muted opacity-60"
      >
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        {m.projects.back}
      </span>
    );
  return (
    <Link
      href="/dashboard/projects"
      className="inline-flex min-h-6 items-center gap-1 rounded text-sm text-fg-muted hover:text-fg"
    >
      <ChevronLeftIcon className="size-4" aria-hidden="true" />
      {m.projects.back}
    </Link>
  );
}

/** The panels that the overview links to (ProjectOverviewTable.tsx). */
const LINKED = ['findings', 'dependencies', 'workflow', 'project-coverage'];

/** What to do about a sync that stopped: what happened, then the two choices (keep watching, or let it go). */
function StoppedGuidance({
  stopped,
  checkedAt,
  account,
  manager,
}: {
  stopped: StoppedSync;
  checkedAt: string | null;
  account: string;
  manager: boolean;
}) {
  const { m, locale } = useI18n();
  const t = m.projects.coverage;
  const g = t.stopped[stopped.reason];
  const date = formatDate(stopped.deletesAfter, locale);
  const time = formatDateTime(checkedAt, locale);
  return (
    <div className="max-w-prose space-y-1 text-fg">
      <p>{format(g.body, { account })}</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>{format(g.keep, { account })}</li>
        <li>
          {g.leave}
          {date &&
            (locale === 'ja'
              ? `${format(t.deletesAfter, { date })}。`
              : ` ${format(t.deletesAfter, { date })}.`)}
        </li>
      </ul>
      <p>{t.stoppedMalicious}</p>
      {!manager && <p className="text-fg-muted">{t.stoppedViewer}</p>}
      <p className="text-fg-muted">
        {time ? format(t.stoppedLastRead, { time }) : t.hint.never}
      </p>
    </div>
  );
}

/**
 * One project: Setup for everyone in the team; Tokens and Settings only for OWNER / ADMIN (for anyone else they are
 * not rendered at all, not just disabled). "Not found" and "not allowed" read the same, as they do in the API.
 */
export default function ProjectDetailView({
  state,
  project,
  role,
  onRetry,
  onDeleted,
  api,
  now,
  workflowApi,
  findingsApi,
  historyApi,
  dependenciesApi,
}: ProjectDetailViewProps) {
  const { m } = useI18n();
  const manager = isManager(role);
  const [issuing, setIssuing] = useState(false);
  // Goes up when a response is confirmed in the findings: an opened history is read again then
  const [acknowledged, setAcknowledged] = useState(0);
  /** The parts above a linked panel whose first answer has not come yet */
  const waitingFor = useRef(new Set<string>());
  const linkScroll = useRef<{ id: string; y: number; top: number } | null>(
    null
  );

  // A link such as /dashboard/projects/<id>#findings points at a panel that exists only after the project was read:
  // the browser's own scroll to the hash has already missed it, so scroll once the project is shown. Only the ids
  // the overview links to are followed.
  useEffect(() => {
    if (state !== 'ready') return;
    const id = window.location.hash.slice(1);
    if (!LINKED.includes(id)) return;
    const panel = document.getElementById(id);
    panel?.scrollIntoView?.();
    waitingFor.current = new Set(['findings', 'dependencies']);
    // Remember where that left the page: the findings above can still grow (see `scrollToLinkAgain`)
    linkScroll.current = {
      id,
      y: window.scrollY,
      top: panel?.getBoundingClientRect().top ?? 0,
    };
  }, [state]);

  // The findings and the dependencies arrive after the project and push the panels below them down, out of view (scroll
  // anchoring does not help when the page was too short to scroll yet). Scroll to the linked panel again, but only if
  // the reader has not scrolled since: scrollY is still where the last scroll left it.
  // Only the first answer of each counts: a "Load again" of the reader must not move the page.
  const scrollToLinkAgain = useCallback((after: string) => {
    const link = linkScroll.current;
    if (!waitingFor.current.delete(after) || !link) return;
    const panel = document.getElementById(link.id);
    const top = panel?.getBoundingClientRect().top ?? link.top;
    if (window.scrollY !== link.y || waitingFor.current.size === 0)
      linkScroll.current = null;
    if (window.scrollY !== link.y) return;
    // (the dependencies are above the workflow panel only: the other targets did not move)
    if (after === 'dependencies' && top === link.top) return;
    panel?.scrollIntoView?.();
    link.y = window.scrollY;
    link.top = panel?.getBoundingClientRect().top ?? top;
  }, []);

  if (state === 'notfound') {
    return (
      <div className="w-full max-w-screen-2xl space-y-4 px-4 py-4 lg:px-6 lg:py-6">
        <BackLink />
        <h1 className="text-xl font-semibold text-fg">
          {m.projects.notFoundTitle}
        </h1>
        <p className="text-sm text-fg-muted" data-testid="project-notfound">
          {m.projects.notFoundBody}
        </p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-screen-2xl space-y-4 px-4 py-4 lg:px-6 lg:py-6">
      <BackLink disabled={issuing} />

      {state === 'loading' && (
        <>
          <h1 ref={arrivalFocusRef} className="text-xl font-semibold text-fg">
            <span className="sr-only">{m.projects.loadingProject}</span>
            <span
              aria-hidden="true"
              className="block h-7 w-48 rounded bg-raised motion-safe:animate-pulse"
            />
          </h1>
          <RowsSkeleton
            rows={2}
            label={m.projects.loadingProject}
            testId="project-loading"
          />
        </>
      )}

      {state === 'error' && (
        <>
          <h1 className="text-xl font-semibold text-fg">
            {m.projects.detailHeading}
          </h1>
          <LoadError onRetry={onRetry} testId="project-error" />
        </>
      )}

      {state === 'ready' && project && role && (
        <>
          <div>
            <h1
              ref={arrivalFocusRef}
              className="break-words text-xl font-semibold text-fg"
            >
              {project.name}
            </h1>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
              <span className="font-mono">{project.slug}</span>
              <span>{project.team.name}</span>
              <span className="rounded border border-line px-1.5 py-0.5 text-xs text-fg">
                {roleLabel(role, m.projects)}
              </span>
            </p>
            {project.coverage && isCovered(project.coverage) && (
              <p className="mt-1 text-sm">
                <CoverageText coverage={project.coverage} />
              </p>
            )}
          </div>

          {project.coverage && !isCovered(project.coverage) && (
            <section
              aria-label={m.projects.coverageLabel}
              id="project-coverage"
              data-testid="project-coverage"
              className={`${PANEL} space-y-1 py-3 text-sm`}
            >
              <p>
                {/* (the guidance below has the times of a sync that stopped) */}
                <CoverageText
                  coverage={project.coverage}
                  withTime={!project.coverage.stopped}
                />
              </p>
              {project.coverage.stopped ? (
                <StoppedGuidance
                  stopped={project.coverage.stopped}
                  checkedAt={project.coverage.checkedAt}
                  account={
                    project.githubRepository?.fullName.split('/')[0] ?? ''
                  }
                  manager={manager}
                />
              ) : (
                project.coverage.state !== 'checked' && (
                  <p className="max-w-prose text-fg-muted">
                    {project.coverage.state === 'unread' &&
                    !project.coverage.checkedAt
                      ? m.projects.coverage.hint.never
                      : m.projects.coverage.hint[project.coverage.state]}
                  </p>
                )
              )}
              {project.githubRepository && (
                <Link
                  href={`/dashboard/settings/github?team=${encodeURIComponent(project.team.id)}`}
                  className="inline-flex min-h-6 items-center text-link underline underline-offset-2"
                >
                  {project.coverage.stopped
                    ? m.projects.coverage.stopped[
                        project.coverage.stopped.reason
                      ].link
                    : m.projects.coverage.githubLink}
                </Link>
              )}
            </section>
          )}

          {/* The findings can be many (each with its controls): a link past them to the tabs (WCAG 2.4.1) */}
          <a href="#project-manage" className={SKIP_LINK}>
            {manager ? m.projects.skipToTabs : m.projects.skipToSetup}
          </a>

          <FindingsPanel
            teamId={project.team.id}
            projectId={project.id}
            onSettled={() => scrollToLinkAgain('findings')}
            onAcknowledged={() => setAcknowledged(n => n + 1)}
            lastRead={!isCovered(project.coverage)}
            {...(findingsApi ? { api: findingsApi } : {})}
          />

          <DependenciesPanel
            projectId={project.id}
            onSettled={() => scrollToLinkAgain('dependencies')}
            lastRead={!isCovered(project.coverage)}
            {...(dependenciesApi ? { api: dependenciesApi } : {})}
          />

          <HistoryPanel
            projectId={project.id}
            changes={acknowledged}
            {...(historyApi ? { api: historyApi } : {})}
          />

          {project.githubRepository && (
            <WorkflowPanel
              projectId={project.id}
              {...(workflowApi ? { api: workflowApi } : {})}
            />
          )}

          {/* The target of the link above: the next Tab goes into the tabs (or the setup) */}
          <div id="project-manage" tabIndex={-1}>
            {manager ? (
              <TabGroup>
                <TabList
                  aria-label={m.projects.tabsLabel}
                  className={`flex gap-1 ${SCROLL_X} border-b border-line pb-2`}
                >
                  <Tab className={TAB} disabled={issuing}>
                    {m.projects.tabSetup}
                  </Tab>
                  <Tab className={TAB} disabled={issuing}>
                    {m.projects.tabTokens}
                  </Tab>
                  <Tab className={TAB} disabled={issuing}>
                    {m.projects.tabSettings}
                  </Tab>
                </TabList>
                <TabPanels className="pt-4">
                  <TabPanel>
                    <SetupPanel
                      canManage
                      githubRepository={project.githubRepository ?? null}
                    />
                  </TabPanel>
                  {/* Kept mounted: unmounting would drop an issue in flight, and with it the plaintext */}
                  <TabPanel unmount={false}>
                    <TokensPanel
                      projectId={project.id}
                      api={api}
                      now={now}
                      onBusyChange={setIssuing}
                    />
                  </TabPanel>
                  <TabPanel>
                    <SettingsPanel
                      project={project}
                      onDeleted={onDeleted}
                      api={api}
                    />
                  </TabPanel>
                </TabPanels>
              </TabGroup>
            ) : (
              <section aria-labelledby="setup-title" className="space-y-3">
                <h2
                  id="setup-title"
                  className="text-base font-semibold text-fg"
                >
                  {m.projects.tabSetup}
                </h2>
                <SetupPanel
                  canManage={false}
                  githubRepository={project.githubRepository ?? null}
                />
              </section>
            )}
          </div>
        </>
      )}
    </div>
  );
}

'use client';

import { TeamSettingsLink } from '../_shared/TeamSettingsLink';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { arrivalFocusRef, takeArrivalNotice } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { ChevronRightIcon, PlusIcon } from '@heroicons/react/16/solid';
import type { ProjectsApi } from './api';
import CreateProjectForm from './CreateProjectForm';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import {
  roleLabel,
  type ProjectListItem,
  type ProjectSummary,
  type TeamOption,
} from './model';
import { CoverageText } from '../_shared/coverage-text';
import { BTN_PRIMARY, PANEL } from '../_shared/ui';

export interface ProjectsViewProps {
  state: 'loading' | 'error' | 'ready';
  projects: ProjectListItem[];
  /** Teams where the user is OWNER / ADMIN; empty hides the create button */
  manageableTeams: TeamOption[];
  /** The GitHub App is set up in this environment: "Connect GitHub" is the first way in, the CLI the second */
  githubConfigured?: boolean;
  onRetry?: () => void;
  onCreated: (project: ProjectSummary) => void;
  api?: Pick<ProjectsApi, 'createProject'>;
}

/**
 * Projects: the repositories whose CI checks dependencies against Ceviora. Presentational; the data lives in
 * ProjectsContent.
 */
export default function ProjectsView({
  state,
  projects,
  manageableTeams,
  githubConfigured = false,
  onRetry,
  onCreated,
  api,
}: ProjectsViewProps) {
  const { m } = useI18n();
  const [creating, setCreating] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const canCreate = state === 'ready' && manageableTeams.length > 0;
  // What the page that led here left to say (a project was deleted): a status that is in the page before its text, and
  // that takes the focus once it has the text (after the heading took it on arrival), as the vendors' saved status does.
  // The text is put in by the effect (it is read once, from outside React); React renders no children in the status
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const text = takeArrivalNotice();
    const el = noticeRef.current;
    if (!text || !el) return;
    el.textContent = text;
    el.focus();
  }, []);

  function closeForm() {
    setCreating(false);
    // The button comes back on the next render; focus it then so keyboard users are not dropped on <body>
    requestAnimationFrame(() => createButton.current?.focus());
  }

  return (
    <div className="w-full max-w-screen-2xl space-y-4 px-4 py-4 lg:px-6 lg:py-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 ref={arrivalFocusRef} className="text-xl font-semibold text-fg">
          {m.projects.title}
        </h1>
        {canCreate && !creating && (
          <button
            type="button"
            ref={createButton}
            onClick={() => setCreating(true)}
            className={BTN_PRIMARY}
          >
            <PlusIcon className="size-4" aria-hidden="true" />
            {m.projects.create}
          </button>
        )}
      </div>

      <p
        ref={noticeRef}
        role="status"
        tabIndex={-1}
        className="text-sm text-success empty:hidden"
      />

      {creating && canCreate && (
        <CreateProjectForm
          teams={manageableTeams}
          onCreated={onCreated}
          onCancel={closeForm}
          api={api}
        />
      )}

      {state === 'loading' && (
        <RowsSkeleton
          label={m.projects.loadingProjects}
          testId="projects-loading"
        />
      )}
      {state === 'error' && (
        <LoadError onRetry={onRetry} testId="projects-error" />
      )}

      {state === 'ready' && projects.length === 0 && (
        <section
          aria-labelledby="projects-empty-title"
          data-testid="projects-empty"
          className={`${PANEL} p-5`}
        >
          <h2
            id="projects-empty-title"
            className="text-base font-semibold text-fg"
          >
            {m.projects.emptyTitle}
          </h2>
          {githubConfigured && (
            <div className="mt-2 space-y-2" data-testid="empty-github">
              <p className="max-w-prose text-sm text-fg-muted">
                {m.projects.emptyGithub}
              </p>
              <Link
                href={
                  manageableTeams[0]
                    ? `/dashboard/settings/github?team=${encodeURIComponent(manageableTeams[0].id)}`
                    : '/dashboard/settings/github'
                }
                className="inline-flex min-h-9 items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                {m.projects.emptyGithubLink}
              </Link>
            </div>
          )}
          <p className="mt-3 max-w-prose text-sm text-fg-muted">
            {githubConfigured && `${m.projects.emptyCliAlt} `}
            {m.projects.emptyBody}
          </p>
          {!canCreate && (
            <p className="mt-2 max-w-prose text-sm text-fg-muted">
              {m.projects.emptyNoPermission} <TeamSettingsLink />
            </p>
          )}
        </section>
      )}

      {state === 'ready' && projects.length > 0 && (
        <ul
          className={`${PANEL} divide-y divide-line`}
          data-testid="projects-list"
        >
          {projects.map(project => (
            <li key={project.id}>
              <Link
                href={`/dashboard/projects/${project.id}`}
                className="flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-raised/60"
              >
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium text-fg sm:truncate">
                    {project.name}
                  </span>
                  <span className="mt-0.5 block break-all font-mono text-xs text-fg-muted sm:truncate">
                    {project.slug}
                  </span>
                  <span className="mt-1 block text-xs empty:hidden">
                    <CoverageText coverage={project.coverage} />
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-fg-muted sm:flex-row sm:items-center sm:gap-3">
                  <span className="max-w-32 truncate sm:max-w-48">
                    {project.team.name}
                  </span>
                  <span className="rounded border border-line px-1.5 py-0.5 text-fg">
                    {roleLabel(project.role, m.projects)}
                  </span>
                </span>
                <ChevronRightIcon
                  className="size-4 shrink-0 text-fg-muted"
                  aria-hidden="true"
                />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

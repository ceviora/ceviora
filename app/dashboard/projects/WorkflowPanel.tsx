'use client';

import { useId } from 'react';
import Link from 'next/link';
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  XCircleIcon,
} from '@heroicons/react/16/solid';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { useLoad } from '../useLoad';
import { RowsSkeleton } from '../_shared/shared';
import { BTN, PANEL } from '../_shared/ui';
import { workflowApi, type WorkflowApi } from './workflow-api';
import { ruleTranslation } from '../workflow-rule-copy';
import { WorkflowSeverityBadge } from '../inbox/InboxList';
import { readWorkflowScanStatus } from '@/app/lib/github-app/sync-status';
import { workflowStatusTone, type StatusTone } from '../settings/github/model';
import {
  githubHref,
  isCompleteState,
  type ProjectWorkflow,
  type WorkflowFindingItem,
} from './workflow-model';

const LINK = 'text-sm text-link underline underline-offset-2';
const BADGE =
  'inline-flex items-center gap-1 rounded-full border border-line-strong px-2 py-0.5 text-xs font-medium text-fg';

const TONE_ICON = {
  ok: CheckCircleIcon,
  neutral: ClockIcon,
  warning: ExclamationTriangleIcon,
  danger: XCircleIcon,
} as const;
const TONE_COLOR: Record<StatusTone, string> = {
  ok: 'text-success',
  neutral: 'text-fg-muted',
  warning: 'text-warning',
  danger: 'text-danger',
};

/**
 * The workflow check of a project that the GitHub App feeds (ADR-0028 section 5): the state of the check and every open
 * finding. A state that is not a complete check is never written as "no problem", and after a partial read the line
 * numbers are said to be able to move. The two rules only the CLI checks are named. Rendered only for such a project.
 */
export default function WorkflowPanel({
  projectId,
  api = workflowApi,
}: {
  projectId: string;
  api?: WorkflowApi;
}) {
  const { m, locale } = useI18n();
  const t = m.projects.workflow;
  const g = m.github.workflow;
  const id = useId();
  const load = useLoad(
    signal => api.getWorkflow(projectId, signal),
    [api, projectId]
  );

  return (
    <section
      id="workflow"
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 space-y-3"
      data-testid="workflow-panel"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg">
        {t.title}
      </h2>
      {load.state === 'loading' && (
        <RowsSkeleton rows={1} label={t.loading} testId="workflow-loading" />
      )}
      {load.state === 'error' && (
        <div
          role="status"
          data-testid="workflow-error"
          className={`${PANEL} flex flex-wrap items-center gap-x-3 gap-y-2 p-4`}
        >
          <p className="min-w-0 flex-1 text-sm text-fg">{t.failed}</p>
          <button type="button" onClick={load.retry} className={BTN}>
            {t.retry}
          </button>
        </div>
      )}
      {load.state === 'ready' && load.data && (
        <Body workflow={load.data} t={t} g={g} locale={locale} idPrefix={id} />
      )}
    </section>
  );
}

function Body({
  workflow,
  t,
  g,
  locale,
  idPrefix,
}: {
  workflow: ProjectWorkflow;
  t: ReturnType<typeof useI18n>['m']['projects']['workflow'];
  g: ReturnType<typeof useI18n>['m']['github']['workflow'];
  locale: ReturnType<typeof useI18n>['locale'];
  idPrefix: string;
}) {
  const { state } = workflow;
  if (state === 'stopped')
    return (
      <div
        data-testid="workflow-stopped"
        className={`${PANEL} space-y-1 p-4`}
        role="status"
      >
        <p className="text-sm font-medium text-fg">{t.stopped}</p>
        <p className="text-sm text-fg-muted">{t.stoppedHint}</p>
      </div>
    );
  if (state === 'no-repository') return null;
  if (state === 'not-enabled')
    return (
      <div
        data-testid="workflow-not-enabled"
        className={`${PANEL} space-y-2 p-4`}
      >
        <p className="text-sm font-medium text-fg">{t.notEnabled}</p>
        <p className="text-sm text-fg-muted">{t.notEnabledHint}</p>
        <Link href="/dashboard/settings/github" className={LINK}>
          {t.openGithubSettings}
        </Link>
      </div>
    );
  if (state === 'repository-off')
    return (
      <p
        data-testid="workflow-repository-off"
        className={`${PANEL} p-4 text-sm text-fg`}
      >
        {t.repositoryOff}
      </p>
    );

  const status = readWorkflowScanStatus(state);
  const tone = workflowStatusTone(status);
  const Icon = TONE_ICON[tone];
  const complete = isCompleteState(status);
  const last = formatDateTime(workflow.lastScanAt, locale);
  return (
    <div className="space-y-3">
      <div className={`${PANEL} space-y-2 p-4`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-fg-muted">{t.statusLabel}:</span>
          <span
            className={BADGE}
            data-testid="workflow-status"
            data-status={status}
          >
            <Icon className={`size-4 ${TONE_COLOR[tone]}`} aria-hidden="true" />
            {g.status[status]}
          </span>
          {last && (
            <span className="text-xs text-fg-muted">
              {format(t.lastScan, { date: last })}
            </span>
          )}
        </div>
        <p className="text-sm text-fg-muted">{g.statusHint[status]}</p>
        {workflow.installation === 'suspended' && (
          <p className="text-sm text-fg">{t.installationSuspended}</p>
        )}
        {workflow.installation === 'removed' && (
          <p className="text-sm text-fg">{t.installationRemoved}</p>
        )}
        {workflow.lineMayShift && (
          <p data-testid="workflow-shift" className="text-sm text-fg">
            {t.shift}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <h3
          id={`${idPrefix}-findings`}
          className="text-sm font-semibold text-fg"
        >
          {format(t.findingsTitle, { count: workflow.findings.length })}
        </h3>
        {workflow.findings.length === 0 ? (
          <p
            data-testid="workflow-none"
            data-complete={complete ? 'true' : 'false'}
            className="text-sm text-fg-muted"
          >
            {complete ? t.noneComplete : t.noneIncomplete}
          </p>
        ) : (
          <ul
            aria-labelledby={`${idPrefix}-findings`}
            className={`${PANEL} divide-y divide-line`}
            data-testid="workflow-findings"
          >
            {workflow.findings.map(f => (
              <FindingRow key={f.id} finding={f} t={t} />
            ))}
          </ul>
        )}
        {workflow.truncated && (
          <p className="text-sm text-fg-muted">
            {format(t.truncated, { count: workflow.findings.length })}
          </p>
        )}
      </div>

      {workflow.cliOnly.length > 0 && (
        <p data-testid="workflow-cli-only" className="text-sm text-fg-muted">
          <span className="font-medium text-fg">{t.cliOnlyTitle}: </span>
          {format(t.cliOnly, {
            rules: workflow.cliOnly.map(r => r.id).join(' / '),
          })}
        </p>
      )}
    </div>
  );
}

function FindingRow({
  finding: f,
  t,
}: {
  finding: WorkflowFindingItem;
  t: ReturnType<typeof useI18n>['m']['projects']['workflow'];
}) {
  const { m } = useI18n();
  // The translation first, the CLI's English original after it (kept, marked lang="en")
  const ja = ruleTranslation(m, f.rule, f);
  const href = githubHref(f.href);
  const place = format(t.location, {
    path: f.path,
    line: f.line ?? '–',
  });
  return (
    <li className="space-y-1.5 px-4 py-3" data-testid="workflow-finding">
      <div className="flex flex-wrap items-center gap-2">
        <WorkflowSeverityBadge severity={f.severity} />
        {ja.title && (
          <span className="text-sm font-medium text-fg">{ja.title}</span>
        )}
        <span
          lang="en"
          className={
            ja.title ? 'text-xs text-fg-muted' : 'text-sm font-medium text-fg'
          }
        >
          {f.title}
        </span>
        <code className="font-mono text-xs text-fg-muted">{f.rule}</code>
      </div>
      <p className="break-all font-mono text-xs text-fg-muted">
        {place}
        {f.job && ` · ${format(t.job, { job: f.job })}`}
        {f.step !== null && ` · ${format(t.step, { step: f.step })}`}
      </p>
      {f.fix && (
        <p className="max-w-prose text-sm text-fg">
          <span className="font-medium">{t.fixTitle}: </span>
          {ja.fix && <span>{ja.fix}</span>}
          <span
            lang="en"
            className={
              ja.fix ? 'mt-0.5 block text-xs text-fg-muted' : undefined
            }
          >
            {f.fix}
          </span>
        </p>
      )}
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK}
        >
          {t.openGithub}
          <span className="sr-only">
            {format(t.openGithubSr, { path: place })}
          </span>
        </a>
      )}
    </li>
  );
}

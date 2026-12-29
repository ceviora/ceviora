'use client';

import { useId } from 'react';
import Link from 'next/link';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { CopyButton } from './CopyButton';
import { CLI_COMMAND, WORKFLOW_SNIPPET } from './model';
import { Rich } from '../_shared/Rich';
import { PANEL, SCROLL_X } from '../_shared/ui';

/** How to wire the check into CI. The names and the command come from model.ts, which follows cli/ceviora-check.mjs. */
export default function SetupPanel({
  canManage,
  githubRepository = null,
}: {
  canManage: boolean;
  /** The repository the project is synced from, when it was made by the GitHub App */
  githubRepository?: { fullName: string } | null;
}) {
  const { m } = useI18n();
  const t = m.projects;
  const id = useId();
  if (githubRepository)
    return (
      <div className="space-y-2" data-testid="setup-github">
        <p className="max-w-prose text-sm text-fg">
          {format(t.githubBound, { repo: githubRepository.fullName })}
        </p>
        <Link
          href="/dashboard/settings/github"
          className="inline-flex min-h-6 items-center text-sm text-link underline underline-offset-2"
        >
          {t.githubBoundLink}
        </Link>
      </div>
    );
  return (
    <div className="space-y-4" data-testid="setup-panel">
      <p className="max-w-prose text-sm text-fg-muted">
        <Rich text={t.setupIntro} />
      </p>

      <ol className="max-w-prose list-decimal space-y-2 pl-5 text-sm text-fg">
        <li>
          {canManage
            ? format(t.setupStepManager, { tab: t.tabTokens })
            : t.setupStepMember}
        </li>
        <li>
          <Rich text={t.setupStepSecret} />
        </li>
        <li>{t.setupStepWorkflow}</li>
      </ol>

      <section aria-labelledby={`${id}-snippet`}>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${id}-snippet`} className="text-sm font-medium text-fg">
            {t.setupWorkflowTitle}
          </h3>
          <CopyButton text={WORKFLOW_SNIPPET} label={t.setupCopyWorkflow} />
        </div>
        {/* A named region (a pre has no role that takes a name): it scrolls sideways, for every role (WCAG 4.1.2). Its
            name is its own, not the section's heading, so the two regions are not read out under the same name */}
        <pre
          role="region"
          tabIndex={0}
          aria-label={t.setupWorkflowCode}
          className={`${SCROLL_X} rounded-lg border border-line bg-canvas p-3 font-mono text-xs leading-relaxed text-fg`}
        >
          <code>{WORKFLOW_SNIPPET}</code>
        </pre>
      </section>

      <ul
        className={`${PANEL} max-w-prose list-disc space-y-1.5 py-3 pl-8 pr-4 text-sm text-fg-muted`}
      >
        {[
          t.setupNoteRef,
          t.setupNoteExit,
          t.setupNoteFlags,
          t.setupNoteTrigger,
          t.setupNoteCli,
          t.setupNotePlaceholders,
        ].map(note => (
          <li key={note}>
            <Rich text={note} />
          </li>
        ))}
      </ul>
    </div>
  );
}

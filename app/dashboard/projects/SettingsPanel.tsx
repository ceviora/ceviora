'use client';

import { useId, useState } from 'react';
import {
  requestArrivalNotice,
  requestHeadingFocus,
  useBusyAction,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { projectsApi, type ProjectsApi } from './api';
import type { ProjectSummary } from './model';
import { Rich } from '../_shared/Rich';
import { BTN_DANGER, FIELD_ERROR, HINT, INPUT, LABEL } from '../_shared/ui';

export interface SettingsPanelProps {
  project: ProjectSummary;
  onDeleted: () => void;
  api?: Pick<ProjectsApi, 'deleteProject'>;
}

/** Deleting asks for the project's name, so that a slip of the finger or a wrong tab cannot do it. */
export default function SettingsPanel({
  project,
  onDeleted,
  api = projectsApi,
}: SettingsPanelProps) {
  const { m } = useI18n();
  const id = useId();
  const [typed, setTyped] = useState('');
  // The button stays disabled until the name matches; while the request is out it is aria-disabled instead, so it keeps
  // the focus (WCAG 2.4.3)
  const { busy, run, buttonProps } = useBusyAction();
  const [error, setError] = useState<string | null>(null);
  const matches = typed === project.name;

  async function remove(event: React.FormEvent) {
    event.preventDefault();
    if (!matches || busy) return;
    await run(async () => {
      setError(null);
      const result = await api.deleteProject(project.id);
      if (result.ok) {
        requestHeadingFocus();
        // The page is gone with the project: the list that comes next says it was deleted (WCAG 4.1.3)
        requestArrivalNotice(
          format(m.projects.deletedNotice, { name: project.name })
        );
        return onDeleted();
      }
      setError(
        result.status === 404
          ? m.projects.deleteNotFound
          : result.status === 429
            ? m.projects.tooMany
            : m.projects.deleteFailed
      );
    });
  }

  return (
    <form
      onSubmit={remove}
      noValidate
      aria-labelledby={`${id}-title`}
      data-testid="settings-panel"
      className="space-y-4 rounded-lg border border-danger/50 bg-danger-subtle p-4"
    >
      <h3 id={`${id}-title`} className="text-base font-semibold text-fg">
        {m.projects.deleteTitle}
      </h3>
      <p id={`${id}-warn`} className="max-w-prose text-sm text-fg">
        {m.projects.deleteWarn}
      </p>
      <div>
        <label htmlFor={`${id}-confirm`} className={LABEL}>
          <Rich
            text={m.projects.deleteConfirmLabel}
            slots={{
              name: <span className="font-mono">{project.name}</span>,
            }}
          />
        </label>
        <input
          id={`${id}-confirm`}
          value={typed}
          onChange={e => setTyped(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${id}-warn ${id}-hint`}
          className={`${INPUT} mt-1 max-w-md`}
        />
        <p id={`${id}-hint`} className={HINT}>
          {m.projects.deleteHint}
        </p>
      </div>
      {error && (
        <p role="alert" className={FIELD_ERROR}>
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={!matches}
        {...buttonProps}
        className={BTN_DANGER}
      >
        {busy ? m.projects.deleting : m.projects.deleteButton}
      </button>
    </form>
  );
}

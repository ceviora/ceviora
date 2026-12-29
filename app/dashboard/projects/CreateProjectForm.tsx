'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { requestHeadingFocus, useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { projectsApi, type ProjectsApi } from './api';
import {
  NAME_MAX,
  SLUG_MAX,
  validateProjectForm,
  type ProjectSummary,
  type TeamOption,
} from './model';
import {
  BTN,
  BTN_PRIMARY,
  FIELD_ERROR,
  HINT,
  INPUT,
  LABEL,
  PANEL,
} from '../_shared/ui';

export interface CreateProjectFormProps {
  /** Teams where the user is OWNER / ADMIN */
  teams: TeamOption[];
  onCreated: (project: ProjectSummary) => void;
  onCancel: () => void;
  api?: Pick<ProjectsApi, 'createProject'>;
}

export default function CreateProjectForm({
  teams,
  onCreated,
  onCancel,
  api = projectsApi,
}: CreateProjectFormProps) {
  const { m } = useI18n();
  const id = useId();
  const [teamId, setTeamId] = useState(teams.length === 1 ? teams[0]!.id : '');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [errors, setErrors] = useState<{
    team?: string;
    name?: string;
    slug?: string;
  }>({});
  const [formError, setFormError] = useState<string | null>(null);
  // aria-disabled while saving, so the button keeps the focus (WCAG 2.4.3)
  const { busy, run, buttonProps } = useBusyAction();
  const teamRef = useRef<HTMLSelectElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const slugRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    (teams.length === 1 ? nameRef : teamRef).current?.focus();
    // Only when the form opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFormError(null);
    const found = validateProjectForm({ teamId, name, slug }, m.projects);
    setErrors(found);
    if (found.team || found.name || found.slug) {
      (found.team ? teamRef : found.name ? nameRef : slugRef).current?.focus();
      return;
    }
    await run(async () => {
      const result = await api.createProject({
        teamId,
        name: name.trim(),
        slug,
      });
      if (result.ok) {
        requestHeadingFocus();
        return onCreated(result.data);
      }
      if (result.status === 409 && result.code === 'SLUG_TAKEN') {
        setErrors({ slug: m.projects.slugTaken });
        slugRef.current?.focus();
      } else if (result.status === 404) {
        setFormError(m.projects.createNotAllowed);
      } else if (result.status === 429) {
        setFormError(m.projects.tooMany);
      } else if (result.status === 400) {
        setFormError(m.projects.checkInput);
      } else {
        setFormError(m.projects.createFailed);
      }
    });
  }

  const err = (key: 'team' | 'name' | 'slug') =>
    errors[key] ? `${id}-${key}-error` : undefined;

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-labelledby={`${id}-title`}
      data-testid="create-project-form"
      className={`${PANEL} space-y-4 p-4`}
    >
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg">
        {m.projects.createTitle}
      </h2>

      <div>
        <label htmlFor={`${id}-team`} className={LABEL}>
          {m.projects.fieldTeam}
        </label>
        <select
          id={`${id}-team`}
          ref={teamRef}
          value={teamId}
          onChange={e => setTeamId(e.target.value)}
          aria-invalid={errors.team ? true : undefined}
          aria-describedby={err('team')}
          className={INPUT}
        >
          <option value="">{m.projects.selectPlaceholder}</option>
          {teams.map(t => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        {errors.team && (
          <p id={err('team')} className={FIELD_ERROR}>
            {errors.team}
          </p>
        )}
      </div>

      <div>
        <label htmlFor={`${id}-name`} className={LABEL}>
          {m.projects.fieldName}
        </label>
        <input
          id={`${id}-name`}
          ref={nameRef}
          value={name}
          onChange={e => setName(e.target.value)}
          maxLength={NAME_MAX}
          autoComplete="off"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={err('name')}
          className={INPUT}
        />
        {errors.name && (
          <p id={err('name')} className={FIELD_ERROR}>
            {errors.name}
          </p>
        )}
      </div>

      <div>
        <label htmlFor={`${id}-slug`} className={LABEL}>
          {m.projects.fieldSlug}
        </label>
        <input
          id={`${id}-slug`}
          ref={slugRef}
          value={slug}
          onChange={e => setSlug(e.target.value)}
          maxLength={SLUG_MAX}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={errors.slug ? true : undefined}
          aria-describedby={[`${id}-slug-hint`, err('slug')]
            .filter(Boolean)
            .join(' ')}
          className={`${INPUT} font-mono`}
        />
        <p id={`${id}-slug-hint`} className={HINT}>
          {m.projects.slugHint}
        </p>
        {errors.slug && (
          <p id={err('slug')} className={FIELD_ERROR}>
            {errors.slug}
          </p>
        )}
      </div>

      {formError && (
        <p role="alert" className="text-sm text-danger">
          {formError}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="submit" {...buttonProps} className={BTN_PRIMARY}>
          {busy ? m.projects.creating : m.projects.create}
        </button>
        <button type="button" onClick={onCancel} className={BTN}>
          {m.projects.cancel}
        </button>
      </div>
    </form>
  );
}

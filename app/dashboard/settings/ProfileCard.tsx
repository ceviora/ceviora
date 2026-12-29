'use client';

import { useId, useState, type FormEvent } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { BTN_PRIMARY, FIELD_ERROR, HINT, INPUT, LABEL } from '../_shared/ui';
import { settingsApi } from './api';
import { NAME_MAX, failureOf, failureText } from './model';
import { Card, Notice } from './SettingsCard';

/** Name (editable: PATCH /api/user/profile), email and role (read only) */
export function ProfileCard() {
  const { user, refreshAuth } = useAuth();
  const { m } = useI18n();
  const t = m.settings;
  const id = useId();
  const [name, setName] = useState(user?.name ?? '');
  const [touched, setTouched] = useState(false);
  const [fieldError, setFieldError] = useState('');
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState(false);
  // aria-disabled while saving, so the button keeps the focus (WCAG 2.4.3)
  const { busy, run, buttonProps } = useBusyAction();

  // The name arrives after the sign-in check: fill the field once, and never overwrite what is being typed
  if (user?.name && !touched && name === '' && !busy) setName(user.name);

  const roleLabel =
    user?.role && user.role in t.roles
      ? t.roles[user.role as keyof typeof t.roles]
      : (user?.role ?? '');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setDone(false);
    setFormError('');
    const trimmed = name.trim();
    const problem =
      trimmed === ''
        ? t.nameForm.required
        : trimmed.length > NAME_MAX
          ? t.nameForm.tooLong
          : '';
    setFieldError(problem);
    if (problem) {
      document.getElementById(`${id}-name`)?.focus();
      return;
    }
    await run(async () => {
      const reply = await settingsApi.updateName(trimmed);
      if (reply.status === 200) {
        setName(trimmed);
        setDone(true);
        await refreshAuth?.();
        return;
      }
      const failure = failureOf(reply.status);
      if (failure === 'invalid') {
        setFieldError(t.nameForm.required);
        document.getElementById(`${id}-name`)?.focus();
      } else {
        setFormError(failureText(t, failure, reply.retryAfter));
      }
    });
  }

  return (
    <Card id="profile" title={t.profile}>
      <form onSubmit={submit} noValidate className="space-y-3">
        <div>
          <label htmlFor={`${id}-name`} className={LABEL}>
            {t.nameForm.label}
          </label>
          <input
            id={`${id}-name`}
            value={name}
            onChange={e => {
              setTouched(true);
              setName(e.target.value);
              setDone(false);
            }}
            autoComplete="name"
            maxLength={NAME_MAX * 2}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={`${id}-name-hint${fieldError ? ` ${id}-name-error` : ''}`}
            className={`${INPUT} mt-1 sm:max-w-sm`}
          />
          <p id={`${id}-name-hint`} className={HINT}>
            {t.nameForm.hint}
          </p>
          {fieldError && (
            <p id={`${id}-name-error`} className={FIELD_ERROR}>
              {fieldError}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" {...buttonProps} className={BTN_PRIMARY}>
            {busy ? t.saving : t.save}
          </button>
          <Notice kind="success" testId="profile-done">
            {done ? t.saved : ''}
          </Notice>
          <Notice kind="error" testId="profile-error">
            {formError}
          </Notice>
        </div>
      </form>
      <dl className="divide-y divide-line border-t border-line">
        <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
          <dt className="text-sm text-fg-muted">
            {t.email}
            <span className="mt-0.5 block text-xs">{t.nameForm.emailNote}</span>
          </dt>
          <dd className="min-w-0 break-all text-sm text-fg">
            {user?.email || '—'}
          </dd>
        </div>
        <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
          <dt className="text-sm text-fg-muted">{t.role}</dt>
          <dd className="min-w-0 break-all text-sm text-fg">
            {roleLabel || '—'}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

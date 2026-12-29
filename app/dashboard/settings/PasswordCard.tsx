'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import {
  useAnnounceUnlessFocused,
  useBusyAction,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import {
  BTN,
  BTN_PRIMARY,
  FIELD_ERROR,
  HINT,
  INPUT,
  LABEL,
} from '../_shared/ui';
import { settingsApi } from './api';
import {
  PASSWORD_MIN,
  failureOf,
  failureText,
  passwordProblems,
} from './model';
import { Card, Notice, goToLogin } from './SettingsCard';

type Field = 'current' | 'next' | 'confirm';

/**
 * Password change (POST /api/user/profile). A change signs every session out, this one included (the server drops
 * the cookies), so success leaves a notice and a way to the sign-in page. The three fields are uncontrolled: a
 * controlled input mirrors its value into the DOM `value` attribute (readable by an attribute selector), so the
 * passwords are read once from the form at submit and the form is reset as soon as the request is sent.
 */
export function PasswordCard() {
  const { m } = useI18n();
  const t = m.settings.password;
  const id = useId();
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [changed, setChanged] = useState(false);
  // aria-disabled while sending, so the button keeps the focus (WCAG 2.4.3); the form is replaced by the notice when it
  // worked: the notice takes the focus then
  const doneRef = useRef<HTMLDivElement>(null);
  const { busy, run, buttonProps } = useBusyAction({ fallbackRef: doneRef });
  // Only when the focus did not land on the notice (the person moved it elsewhere during the request): the live region
  // tells the result. When the focus is on the notice, it is told by that (never both)
  const announce = useAnnounceUnlessFocused(
    changed ? `${t.doneTitle}. ${t.done}` : '',
    doneRef
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const read = (name: Field) => {
      const value = data.get(name);
      return typeof value === 'string' ? value : '';
    };
    const current = read('current');
    const next = read('next');
    const confirm = read('confirm');
    setFormErrors([]);
    const found: Partial<Record<Field, string>> = {};
    if (current === '') found.current = t.currentRequired;
    if (next.length < PASSWORD_MIN) found.next = t.tooShort;
    if (confirm !== next) found.confirm = t.mismatch;
    setErrors(found);
    const first = (['current', 'next', 'confirm'] as const).find(f => found[f]);
    if (first) {
      document.getElementById(`${id}-${first}`)?.focus();
      return;
    }
    await run(async () => {
      const reply = await settingsApi.changePassword(current, next);
      // the secrets leave the form whatever the answer is
      form.reset();
      if (reply.status === 200) {
        setChanged(true);
        return;
      }
      const failure = failureOf(reply.status);
      if (failure === 'invalid') {
        const problems = passwordProblems(reply.body, t);
        setFormErrors(problems.length > 0 ? problems : [t.failed]);
        document.getElementById(`${id}-current`)?.focus();
      } else {
        setFormErrors([failureText(m.settings, failure, reply.retryAfter)]);
      }
    });
  }

  const describe = (field: Field, extra?: string) =>
    [extra, errors[field] ? `${id}-${field}-error` : undefined]
      .filter(Boolean)
      .join(' ') || undefined;

  const field = (
    name: Field,
    label: string,
    autoComplete: string,
    hintId?: string
  ) => (
    <div>
      <label htmlFor={`${id}-${name}`} className={LABEL}>
        {label}
      </label>
      <input
        id={`${id}-${name}`}
        name={name}
        type="password"
        autoComplete={autoComplete}
        aria-invalid={errors[name] ? true : undefined}
        aria-describedby={describe(name, hintId)}
        className={`${INPUT} mt-1 sm:max-w-sm`}
      />
      {errors[name] && (
        <p id={`${id}-${name}-error`} className={FIELD_ERROR}>
          {errors[name]}
        </p>
      )}
    </div>
  );

  return (
    <Card id="password" title={t.title} description={t.description}>
      <p role="status" className="sr-only">
        {announce}
      </p>
      {changed ? (
        <div
          ref={doneRef}
          tabIndex={-1}
          data-testid="password-done"
          className="space-y-3 rounded-md border border-success/50 bg-success-subtle px-4 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <p className="text-sm font-medium text-fg">{t.doneTitle}</p>
          <p className="text-sm text-fg">{t.done}</p>
          <button type="button" className={BTN} onClick={goToLogin}>
            {t.toLogin}
          </button>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className="space-y-3">
          {field('current', t.current, 'current-password')}
          {field('next', t.next, 'new-password', `${id}-next-hint`)}
          <p id={`${id}-next-hint`} className={`${HINT} -mt-2`}>
            {t.nextHint}
          </p>
          {field('confirm', t.confirm, 'new-password')}
          <div className="flex flex-wrap items-start gap-3">
            <button type="submit" {...buttonProps} className={BTN_PRIMARY}>
              {busy ? t.submitting : t.submit}
            </button>
            <div
              role="alert"
              data-testid="password-error"
              className="empty:hidden"
            >
              {formErrors.length === 1 && (
                <p className="text-sm text-danger">{formErrors[0]}</p>
              )}
              {formErrors.length > 1 && (
                <ul className="list-disc space-y-0.5 pl-5 text-sm text-danger">
                  {formErrors.map(message => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </form>
      )}
    </Card>
  );
}

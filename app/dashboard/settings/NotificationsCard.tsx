'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import {
  CheckCircleIcon,
  ExclamationCircleIcon,
  InformationCircleIcon,
  MinusCircleIcon,
} from '@heroicons/react/16/solid';
import { useAuth } from '@/hooks/useAuth';
import { useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import {
  BTN,
  BTN_DANGER_OUTLINE,
  BTN_PRIMARY,
  FIELD_ERROR,
  HINT,
  INPUT,
  LABEL,
} from '../_shared/ui';
import { StoppedNotice } from '../StoppedNotice';
import { isObject } from '../_shared/http';
import { MAX_EMAIL_BATCHES_PER_HOUR } from '@/app/lib/supply-chain/email-cap';
import { maskDestination } from '@/app/lib/notifications/preference-redact';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { swapAndFocus } from '@/app/lib/a11y/focus-after-swap';
import { useLoad } from '../useLoad';
import { settingsApi } from './api';
import {
  CHANNELS,
  channelState,
  MAIN_FIELD,
  failureOf,
  isSlackUrlRejection,
  testFailureCode,
  failureText,
  findPreference,
  readPreferences,
  savedPreference,
  storedUrl,
  toDraft,
  toInput,
  validateDraft,
  type Channel,
  type ChannelState,
  type Draft,
  type PreferenceItem,
} from './model';
import { Card, ConfirmDialog, Notice } from './SettingsCard';

/** Notification destinations: email, Slack and webhook (GET / POST / DELETE /api/notifications/preferences) */
export function NotificationsCard() {
  const { m } = useI18n();
  const t = m.settings.notify;
  const load = useLoad(signal => settingsApi.listPreferences(signal));
  const [resetting, setResetting] = useState(false);
  const [busy, setBusy] = useState(false);
  const resetRef = useRef<HTMLButtonElement>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const list = load.data?.items ?? [];
  // Incidents reach Slack and webhooks only while the server's switch is on (ADR-0031 section 4)
  const description = load.data?.externalNotify
    ? t.descriptionExternal
    : t.description;

  async function reset() {
    setBusy(true);
    setMessage('');
    setError('');
    const reply = await settingsApi.resetPreferences();
    setBusy(false);
    setResetting(false);
    if (reply.status === 200) {
      setMessage(t.resetDone);
      load.reload();
    } else {
      setError(
        `${t.resetFailed} ${failureText(m.settings, failureOf(reply.status), reply.retryAfter)}`
      );
    }
  }

  const replace = (item: PreferenceItem) =>
    load.mutate(current => ({
      externalNotify: current?.externalNotify ?? false,
      items: [
        ...(current?.items ?? []).filter(p => p.channel !== item.channel),
        item,
      ],
    }));

  return (
    <Card id="notifications" title={t.title} description={description}>
      {load.state === 'loading' && (
        <RowsSkeleton rows={3} label={t.loading} testId="notify-loading" />
      )}
      {load.state === 'error' && (
        <LoadError
          message={t.loadFailed}
          onRetry={load.retry}
          testId="notify-load-error"
        />
      )}
      {load.state === 'ready' && (
        <>
          <StoppedNotice
            data={{ noticesOff: load.data?.noticesOff === true }}
          />
          <details className="rounded-md border border-line px-3 py-2 text-sm">
            <summary className="list-item list-inside min-h-6 cursor-pointer py-0.5 font-medium text-fg marker:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
              {t.detailTitle}
            </summary>
            <p className="mt-2 text-fg-muted">{t.detailBody}</p>
          </details>
          <div className="space-y-4">
            {CHANNELS.map(channel => (
              <ChannelForm
                key={channel}
                channel={channel}
                saved={findPreference(list, channel)}
                externalNotify={load.data?.externalNotify ?? false}
                onSaved={replace}
              />
            ))}
          </div>
          <div
            role="group"
            aria-labelledby="notify-danger-title"
            className="space-y-2 rounded-md border border-danger/40 px-4 py-3"
          >
            <h3
              id="notify-danger-title"
              className="text-sm font-semibold text-danger"
            >
              {t.dangerTitle}
            </h3>
            <p className="text-sm text-fg-muted">{t.dangerBody}</p>
            <button
              ref={resetRef}
              type="button"
              className={BTN_DANGER_OUTLINE}
              onClick={() => setResetting(true)}
            >
              {t.reset}
            </button>
          </div>
        </>
      )}
      <Notice kind="success" testId="notify-reset-done">
        {message}
      </Notice>
      <Notice kind="error" testId="notify-reset-error">
        {error}
      </Notice>
      <ConfirmDialog
        open={resetting}
        title={t.resetTitle}
        body={t.resetBody}
        confirmLabel={t.resetConfirm}
        busyLabel={t.resetting}
        busy={busy}
        onConfirm={reset}
        onClose={() => setResetting(false)}
        returnRef={resetRef}
        testId="notify-reset-confirm"
      />
    </Card>
  );
}

const STATE_STYLE: Record<ChannelState, string> = {
  on: 'border-success/50 text-success',
  off: 'border-line-strong text-fg-muted',
  unset: 'border-warning/50 text-warning',
  testOnly: 'border-line-strong text-fg-muted',
};

/** The state of a destination, in words and an icon (not by colour alone) */
function StateBadge({
  channel,
  state,
}: {
  channel: Channel;
  state: ChannelState;
}) {
  const { m } = useI18n();
  const Icon =
    state === 'on'
      ? CheckCircleIcon
      : state === 'off'
        ? MinusCircleIcon
        : state === 'testOnly'
          ? InformationCircleIcon
          : ExclamationCircleIcon;
  return (
    <span
      data-testid={`notify-${channel.toLowerCase()}-state`}
      data-state={state}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${STATE_STYLE[state]}`}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      {m.settings.notify.state[state]}
    </span>
  );
}

function ChannelForm({
  channel,
  saved,
  externalNotify,
  onSaved,
}: {
  channel: Channel;
  saved: PreferenceItem;
  externalNotify: boolean;
  onSaved: (item: PreferenceItem) => void;
}) {
  const { m } = useI18n();
  const { user } = useAuth();
  const t = m.settings.notify;
  const title = { EMAIL: t.email, SLACK: t.slack, WEBHOOK: t.webhook }[channel]
    .title;
  const id = `${useId()}-${channel.toLowerCase()}`;

  const initial = toDraft(channel, saved);
  const initialKey = JSON.stringify(initial);
  // the saved URL is not in the draft, but a new saved one must reset the form too
  const savedKey = `${initialKey}${storedUrl(channel, saved)}`;
  const [draft, setDraft] = useState<Draft>(initial);
  // what the server holds changed (a save, a reset, a reload): the form shows it
  const [seen, setSeen] = useState(savedKey);
  if (seen !== savedKey) {
    setSeen(savedKey);
    setDraft(initial);
  }

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState('');
  // Save and test are one at a time. While one is out the buttons are aria-disabled, not disabled: the pressed one keeps
  // the focus (WCAG 2.4.3)
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const action = useBusyAction();
  // "Change" and "Keep the saved one" replace themselves (the button by the URL field, the field by the button): the
  // replacement is rendered in the same event and takes the focus, or it would drop to the page (WCAG 2.4.3). Both have
  // the same id, `${id}-${key}` (swapAndFocus).

  const dirty = JSON.stringify(draft) !== initialKey;
  const set = (key: string, value: string | boolean) => {
    setDraft(d => ({ ...d, [key]: value }));
    setDone('');
    setFormError('');
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy !== null) return;
    setDone('');
    setFormError('');
    const found = validateDraft(channel, draft, t, saved);
    setErrors(found);
    const bad = Object.keys(found)[0];
    if (bad) {
      document.getElementById(`${id}-${bad}`)?.focus();
      return;
    }
    const input = toInput(channel, draft, saved);
    await action.run(async () => {
      setBusy('save');
      const reply = await settingsApi.savePreference(input);
      setBusy(null);
      if (reply.status === 200) {
        const row = readPreferences(reply.body)?.find(
          p => p.channel === channel
        );
        onSaved(savedPreference(input, saved, row));
        setDone(m.settings.saved);
        return;
      }
      const failure = failureOf(reply.status);
      if (failure === 'invalid' && channel !== 'EMAIL') {
        const key = MAIN_FIELD[channel];
        setErrors({
          [key]:
            channel === 'SLACK'
              ? t.invalidSlackUrl
              : isSlackUrlRejection(reply.body)
                ? t.webhookUrlIsSlack
                : t.invalidUrl,
        });
        document.getElementById(`${id}-${key}`)?.focus();
      } else {
        setFormError(failureText(m.settings, failure, reply.retryAfter));
      }
    });
  }

  async function test() {
    if (busy !== null) return;
    setDone('');
    setFormError('');
    await action.run(async () => {
      setBusy('test');
      const reply = await settingsApi.sendTest(channel);
      setBusy(null);
      if (reply.status === 200)
        return setDone(
          isObject(reply.body) && reply.body.delivery === 'local'
            ? t.testLocal
            : t.testOk
        );
      const failure = failureOf(reply.status);
      const code = testFailureCode(reply.body);
      // a closed code (400 or 422) has its own sentence; nothing else of the body is shown
      if (code !== null) return setFormError(t.testFailures[code]);
      if (
        failure === 'invalid' &&
        isObject(reply.body) &&
        reply.body.code === 'TEST_EMAIL_OWN_ADDRESS_ONLY'
      )
        return setFormError(t.testEmailOwnOnly);
      setFormError(
        failure === 'invalid' || failure === 'server'
          ? t.testFailed
          : failureText(m.settings, failure, reply.retryAfter)
      );
    });
  }

  const testBlock = dirty
    ? t.testDirty
    : !saved.isEnabled
      ? t.testNeedsEnabled
      : '';

  const text = (
    key: string,
    label: string,
    hint: string | undefined,
    type: 'text' | 'url'
  ) => (
    <div>
      <label htmlFor={`${id}-${key}`} className={LABEL}>
        {label}
      </label>
      <input
        id={`${id}-${key}`}
        type={type}
        value={String(draft[key] ?? '')}
        onChange={e => set(key, e.target.value)}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={
          [
            hint ? `${id}-${key}-hint` : '',
            errors[key] ? `${id}-${key}-error` : '',
          ]
            .filter(Boolean)
            .join(' ') || undefined
        }
        className={`${INPUT} mt-1`}
      />
      {hint && (
        <p id={`${id}-${key}-hint`} className={HINT}>
          {hint}
        </p>
      )}
      {errors[key] && (
        <p id={`${id}-${key}-error`} className={FIELD_ERROR}>
          {errors[key]}
        </p>
      )}
    </div>
  );

  /**
   * A destination URL is a secret (a Slack Incoming Webhook URL is the key itself): the saved one is shown
   * masked, and the field opens empty only when the person asks to change it. Saved empty, it opens at once.
   */
  const secret = (key: string, label: string, hint: string) => {
    const stored = storedUrl(channel, saved);
    if (stored === '' || draft.editUrl === true) {
      return (
        <div>
          {text(
            key,
            label,
            stored === '' ? hint : `${hint} ${t.keepHint}`,
            'url'
          )}
          {stored !== '' && (
            <button
              type="button"
              className={`${BTN} mt-2`}
              onClick={() =>
                swapAndFocus(`${id}-${key}`, () => {
                  setDraft(d => ({ ...d, editUrl: false, [key]: '' }));
                  setErrors(e => ({ ...e, [key]: '' }));
                })
              }
            >
              {t.keepSaved}
            </button>
          )}
        </div>
      );
    }
    return (
      <div>
        <span id={`${id}-${key}-label`} className={LABEL}>
          {label}
        </span>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <code
            data-testid={`notify-${channel.toLowerCase()}-masked`}
            className="min-w-0 break-all font-mono text-sm text-fg"
          >
            {maskDestination(stored)}
          </code>
          <button
            type="button"
            id={`${id}-${key}`}
            className={BTN}
            aria-describedby={`${id}-${key}-label${errors[key] ? ` ${id}-${key}-error` : ''}`}
            onClick={() =>
              swapAndFocus(`${id}-${key}`, () =>
                setDraft(d => ({ ...d, editUrl: true }))
              )
            }
          >
            {t.change}
          </button>
        </div>
        <p className={HINT}>{t.secretSaved}</p>
        {errors[key] && (
          <p id={`${id}-${key}-error`} className={FIELD_ERROR}>
            {errors[key]}
          </p>
        )}
      </div>
    );
  };

  const state = channelState(channel, saved, externalNotify);

  return (
    <form
      onSubmit={save}
      noValidate
      aria-labelledby={`${id}-title`}
      data-testid={`notify-${channel.toLowerCase()}`}
      className="space-y-3 rounded-md border border-line px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={`${id}-title`} className="text-sm font-semibold text-fg">
            {title}
          </h3>
          <StateBadge channel={channel} state={state} />
          {dirty && (
            <span className="text-xs font-medium text-fg-muted">
              {t.unsaved}
            </span>
          )}
        </div>
        <label className="flex min-h-6 items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            checked={draft.enabled === true}
            onChange={e => set('enabled', e.target.checked)}
            className="size-4"
          />
          {t.enabled}
        </label>
      </div>
      {channel === 'EMAIL' && (
        <div className="space-y-2">
          <p className={HINT}>
            {format(t.email.account, { email: user?.email ?? '' })}
          </p>
          <details className="text-sm">
            <summary className="list-item list-inside min-h-6 w-fit cursor-pointer py-0.5 text-fg-muted marker:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
              {t.email.rulesTitle}
            </summary>
            <p className="mt-1 text-fg-muted">
              {format(t.email.rules, { max: MAX_EMAIL_BATCHES_PER_HOUR })}
            </p>
          </details>
        </div>
      )}
      {channel === 'SLACK' && (
        <>{secret('webhookUrl', t.slack.url, t.slack.urlHint)}</>
      )}
      {channel === 'WEBHOOK' && secret('url', t.webhook.url, t.webhook.urlHint)}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line pt-3">
        <button
          type="submit"
          aria-disabled={busy !== null || undefined}
          className={dirty ? BTN_PRIMARY : BTN}
        >
          {busy === 'save' ? m.settings.saving : t.save}
        </button>
        <button
          type="button"
          onClick={test}
          disabled={testBlock !== ''}
          aria-disabled={busy !== null || undefined}
          aria-describedby={testBlock ? `${id}-test-hint` : undefined}
          className={BTN}
        >
          {busy === 'test' ? t.testing : t.test}
        </button>
      </div>
      {testBlock && (
        <p id={`${id}-test-hint`} className="text-xs text-fg-muted">
          {testBlock}
        </p>
      )}
      <Notice kind="success" testId={`notify-${channel.toLowerCase()}-done`}>
        {done}
      </Notice>
      <Notice kind="error" testId={`notify-${channel.toLowerCase()}-error`}>
        {formError}
      </Notice>
    </form>
  );
}

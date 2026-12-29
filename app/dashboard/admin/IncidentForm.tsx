'use client';

import { useId, useRef, useState } from 'react';
import {
  useAnnounceUnlessFocused,
  useBusyAction,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { safeHttpsUrl } from '@/app/lib/vendors/https-url';
import { INCIDENT_TITLE_MAX } from '@/app/lib/vendors/limits';
import { BTN, BTN_PRIMARY, HINT, INPUT, LABEL } from '../_shared/ui';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { useLoad } from '../useLoad';
import { adminApi, type AdminApi } from './api';
import { Field, useFocusRegistry } from './Field';
import Gate from './Gate';
import { errorMessage } from './model';

const ORDER = ['vendor', 'title', 'sourceUrl', 'publishedAt'] as const;
type Key = (typeof ORDER)[number];
type Errors = Partial<Record<Key, string>>;

export default function IncidentForm({
  api = adminApi,
  now = () => Date.now(),
}: {
  api?: AdminApi;
  /** Injected so "in the future" is deterministic in tests */
  now?: () => number;
}) {
  return (
    <Gate access="super">
      <IncidentFormBody api={api} now={now} />
    </Gate>
  );
}

function IncidentFormBody({ api, now }: { api: AdminApi; now: () => number }) {
  const { m } = useI18n();
  const t = m.admin.incident;
  const id = useId();
  const load = useLoad(signal => api.listVendors(signal));
  const [vendorId, setVendorId] = useState('');
  const [title, setTitle] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [publishedAt, setPublishedAt] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState('');
  // The form is replaced by the result when it worked: the result takes the focus then (WCAG 2.4.3)
  const doneRef = useRef<HTMLParagraphElement>(null);
  const { busy, run, buttonProps } = useBusyAction({ fallbackRef: doneRef });
  // Only when the focus did not land on the result (the person moved it elsewhere during the request): the live region
  // tells the result. When the focus is on the result, it is told by that (never both)
  const announce = useAnnounceUnlessFocused(done, doneRef);
  const { register, focus } = useFocusRegistry();
  const vendors = load.data ?? [];

  function validate(): Errors {
    const trimmed = title.trim();
    const when = new Date(publishedAt).getTime();
    const url = sourceUrl.trim();
    const found: Errors = {
      vendor: vendorId ? undefined : t.errors.vendorRequired,
      title: !trimmed
        ? t.errors.titleRequired
        : Array.from(trimmed).length > INCIDENT_TITLE_MAX
          ? t.errors.titleTooLong
          : undefined,
      sourceUrl: !url
        ? t.errors.sourceUrlRequired
        : safeHttpsUrl(url)
          ? undefined
          : t.errors.sourceUrlInvalid,
      publishedAt: Number.isNaN(when)
        ? t.errors.publishedAtRequired
        : when > now()
          ? t.errors.publishedAtFuture
          : undefined,
    };
    for (const key of ORDER) if (!found[key]) delete found[key];
    return found;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    const found = validate();
    setErrors(found);
    const first = ORDER.find(key => found[key]);
    if (first) return focus(first);
    await run(async () => {
      const result = await api.createIncident({
        vendorId,
        title: title.trim(),
        sourceUrl: sourceUrl.trim(),
        publishedAt: new Date(publishedAt).toISOString(),
        confidence: 'suspected',
      });
      if (!result.ok)
        return setFormError(
          errorMessage(result, t.errors, {
            '422': t.errors.confirmedNotAllowed,
            CONFIRMED_NOT_ALLOWED: t.errors.confirmedNotAllowed,
          })
        );
      const message = format(
        !result.data.willNotify
          ? t.registeredStoredOnly
          : result.data.notify === 'queued'
            ? t.registeredNotifyNow
            : result.data.notify === 'disabled'
              ? t.registeredJobDisabled
              : t.registeredNotify,
        { title: title.trim() }
      );
      setDone(message);
    });
  }

  function reset() {
    setDone('');
    setTitle('');
    setSourceUrl('');
    setPublishedAt('');
    setErrors({});
  }

  const ready = load.state === 'ready' && vendors.length > 0;

  return (
    <>
      <header>
        <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
      </header>

      {load.state === 'loading' && (
        <RowsSkeleton rows={1} label={t.loading} testId="incident-loading" />
      )}
      {load.state === 'error' && (
        <LoadError onRetry={load.retry} testId="incident-error" />
      )}
      {load.state === 'ready' && vendors.length === 0 && (
        <p className="text-sm text-fg-muted">{t.noVendors}</p>
      )}

      {/* Not a live region: the focus that moves here is the one way the result is told (no double reading) */}
      <p
        ref={doneRef}
        tabIndex={-1}
        className="text-sm text-success focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus empty:hidden"
      >
        {done}
      </p>
      <p role="status" className="sr-only">
        {announce}
      </p>
      {ready && done && (
        <button type="button" className={BTN} onClick={reset}>
          {t.registerAnother}
        </button>
      )}

      {ready && !done && (
        <form onSubmit={submit} noValidate className="space-y-5">
          <Field
            id={`${id}-vendor`}
            label={t.fieldVendor}
            error={errors.vendor}
          >
            {props => (
              <select
                {...props}
                ref={register('vendor')}
                value={vendorId}
                onChange={e => setVendorId(e.target.value)}
                className={INPUT}
              >
                <option value="">{t.selectPlaceholder}</option>
                {vendors.map(v => (
                  <option key={v.id} value={v.id}>
                    {v.displayName}
                  </option>
                ))}
              </select>
            )}
          </Field>

          <Field
            id={`${id}-title`}
            label={t.fieldTitleText}
            hint={t.titleHint}
            error={errors.title}
          >
            {props => (
              <input
                {...props}
                ref={register('title')}
                value={title}
                onChange={e => setTitle(e.target.value)}
                className={INPUT}
              />
            )}
          </Field>

          <Field
            id={`${id}-sourceUrl`}
            label={t.fieldSourceUrl}
            hint={t.sourceUrlHint}
            error={errors.sourceUrl}
          >
            {props => (
              <input
                {...props}
                ref={register('sourceUrl')}
                value={sourceUrl}
                onChange={e => setSourceUrl(e.target.value)}
                placeholder="https://"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                className={`${INPUT} font-mono`}
              />
            )}
          </Field>

          <Field
            id={`${id}-publishedAt`}
            label={t.fieldPublishedAt}
            error={errors.publishedAt}
          >
            {props => (
              <input
                {...props}
                ref={register('publishedAt')}
                type="datetime-local"
                value={publishedAt}
                onChange={e => setPublishedAt(e.target.value)}
                className={`${INPUT} max-w-xs`}
              />
            )}
          </Field>

          <div>
            <label htmlFor={`${id}-confidence`} className={LABEL}>
              {t.fieldConfidence}
            </label>
            <select
              id={`${id}-confidence`}
              disabled
              value="suspected"
              aria-describedby={`${id}-confidence-note`}
              className={`${INPUT} mt-1 max-w-xs`}
            >
              <option value="suspected">{t.confidenceSuspected}</option>
            </select>
            <p id={`${id}-confidence-note`} className={HINT}>
              {t.confidenceNote}
            </p>
          </div>

          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>

          <button type="submit" {...buttonProps} className={BTN_PRIMARY}>
            {busy ? t.submitting : t.submit}
          </button>
        </form>
      )}
    </>
  );
}

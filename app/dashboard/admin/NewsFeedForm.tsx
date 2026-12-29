'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format, type Messages } from '@/app/lib/i18n/messages';
import { newsFeedUrlProblem } from '@/app/lib/news/host-allowlist';
import { BTN, BTN_PRIMARY, FIELD_ERROR, INPUT, PANEL } from '../_shared/ui';
import { Field, useFocusRegistry } from './Field';
import { errorMessage } from './model';
import type { NewsFeedsApi, NewsFeedsPayload } from './news-feeds-api';

type T = Messages['admin']['newsFeeds'];
type Key = 'name' | 'url' | 'terms';
type Errors = Partial<Record<Key, string>>;

const NAME_MAX = 100;
const URL_MAX = 2048;
const ORDER: Key[] = ['name', 'url', 'terms'];

const PROBLEM_MESSAGE = {
  'invalid-url': 'urlInvalid',
  scheme: 'urlHttps',
  credentials: 'urlCredentials',
  port: 'urlPort',
  'host-not-allowed': 'urlDomain',
} as const;

/** The early hint for a URL: the same rule as the server's (newsFeedUrlProblem), shown as a sentence. */
function urlProblem(
  raw: string,
  domains: readonly string[],
  t: T
): string | undefined {
  if (!raw.trim()) return t.errors.urlRequired;
  const problem = newsFeedUrlProblem(raw, domains);
  return problem ? t.errors[PROBLEM_MESSAGE[problem]] : undefined;
}

export interface NewsFeedFormProps {
  /** What the API said about the allowlist, the limit and how we identify ourselves. */
  info: Pick<NewsFeedsPayload, 'allowedDomains' | 'crawl'>;
  onSaved: (name: string) => void;
  onCancel: () => void;
  api: Pick<NewsFeedsApi, 'createNewsFeed'>;
}

export default function NewsFeedForm({
  info,
  onSaved,
  onCancel,
  api,
}: NewsFeedFormProps) {
  const { m } = useI18n();
  const t = m.admin.newsFeeds;
  const id = useId();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [terms, setTerms] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState('');
  // aria-disabled while saving, so the button keeps the focus (WCAG 2.4.3)
  const { busy, run, buttonProps } = useBusyAction();
  const { register, focus } = useFocusRegistry();
  // The form opens in place of the "Register a feed" button, which is gone: the heading takes the focus, or it would drop
  // to the page (WCAG 2.4.3). The heading, not the first field: what comes before the fields (the domains that can be
  // registered, the alert when the contact URL is not set) is not skipped, as on the vendor form. Only when it opens.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // a link only for a URL that passes the same rule as registration (so the host is one that can be registered)
  const robotsHost =
    url.trim() && newsFeedUrlProblem(url, info.allowedDomains) === null
      ? new URL(url.trim()).hostname
      : null;

  function validate(): Errors {
    const trimmed = name.trim();
    const found: Errors = {
      name: !trimmed
        ? t.errors.nameRequired
        : trimmed.length > NAME_MAX
          ? t.errors.nameTooLong
          : undefined,
      url: urlProblem(url, info.allowedDomains, t),
      terms: terms ? undefined : t.errors.termsRequired,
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
      const result = await api.createNewsFeed({
        name: name.trim(),
        url: url.trim(),
      });
      if (result.ok) return onSaved(name.trim());
      switch (result.code) {
        case 'NAME_TAKEN':
          setErrors({ name: t.errors.nameTaken });
          return focus('name');
        case 'URL_TAKEN':
          setErrors({ url: t.errors.urlTaken });
          return focus('url');
        case 'URL_NOT_ALLOWED':
          setErrors({ url: t.errors.urlNotAllowed });
          return focus('url');
        case 'LIMIT_REACHED':
          return setFormError(t.errors.limitReached);
        case 'CONTACT_URL_REQUIRED':
          return setFormError(t.errors.contactRequired);
        default:
          return setFormError(errorMessage(result, t.errors));
      }
    });
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-labelledby={`${id}-title`}
      className={`${PANEL} space-y-5 p-4`}
    >
      <h2
        id={`${id}-title`}
        ref={headingRef}
        tabIndex={-1}
        className="text-base font-semibold text-fg"
      >
        {t.formTitle}
      </h2>

      <section
        aria-labelledby={`${id}-info`}
        className="space-y-3 rounded-md border border-line bg-canvas p-3 text-sm text-fg"
      >
        <h3 id={`${id}-info`} className="font-medium">
          {t.infoTitle}
        </h3>
        {!info.crawl.contactConfigured && (
          <p
            role="alert"
            data-testid="news-feed-contact-missing"
            className="font-medium text-danger"
          >
            {t.contactMissing}
          </p>
        )}
        <dl className="space-y-3">
          <div>
            <dt className="font-medium">{t.storesTitle}</dt>
            <dd className="text-fg-muted">{t.stores}</dd>
          </div>
          <div>
            <dt className="font-medium">{t.uaTitle}</dt>
            <dd className="text-fg-muted">
              {t.ua}
              <code
                data-testid="news-feed-ua"
                className="mt-1 block break-all font-mono text-fg"
              >
                {info.crawl.userAgent}
              </code>
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t.intervalTitle}</dt>
            <dd className="text-fg-muted">
              {format(t.interval, { minutes: info.crawl.intervalMinutes })}
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t.robotsTitle}</dt>
            <dd className="text-fg-muted">
              <span data-testid="news-feed-robots-auto" className="mb-1 block">
                {t.robotsAuto}
              </span>
              {robotsHost ? (
                <a
                  data-testid="news-feed-robots"
                  href={`https://${robotsHost}/robots.txt`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all text-link underline underline-offset-2"
                >
                  {format(t.robotsLink, { host: robotsHost })}
                </a>
              ) : (
                t.robotsEmpty
              )}
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t.domainsTitle}</dt>
            <dd className="text-fg-muted">
              {t.domainsHint}
              <ul
                data-testid="news-feed-domains"
                className="mt-1 flex flex-wrap gap-1.5"
              >
                {info.allowedDomains.map(domain => (
                  <li
                    key={domain}
                    className="rounded border border-line px-1.5 py-0.5 font-mono text-xs text-fg"
                  >
                    {domain}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      </section>

      <Field
        id={`${id}-name`}
        label={t.fieldName}
        hint={t.nameHint}
        error={errors.name}
      >
        {props => (
          <input
            {...props}
            ref={register('name')}
            value={name}
            onChange={e => setName(e.target.value)}
            maxLength={NAME_MAX}
            autoComplete="off"
            className={INPUT}
          />
        )}
      </Field>

      <Field
        id={`${id}-url`}
        label={t.fieldUrl}
        hint={t.urlHint}
        error={errors.url}
      >
        {props => (
          <input
            {...props}
            ref={register('url')}
            type="url"
            value={url}
            onChange={e => setUrl(e.target.value)}
            maxLength={URL_MAX}
            autoComplete="off"
            spellCheck={false}
            placeholder="https://www.cisa.gov/…"
            className={`${INPUT} font-mono`}
          />
        )}
      </Field>

      <div>
        <p className="text-sm font-medium text-fg">{t.fieldTerms}</p>
        <label
          htmlFor={`${id}-terms`}
          className="mt-1 flex items-start gap-2 text-sm text-fg"
        >
          <input
            id={`${id}-terms`}
            ref={register('terms')}
            type="checkbox"
            checked={terms}
            onChange={e => setTerms(e.target.checked)}
            aria-required="true"
            aria-invalid={errors.terms ? true : undefined}
            aria-describedby={errors.terms ? `${id}-terms-err` : undefined}
            className="mt-0.5 size-4 shrink-0"
          />
          <span>{t.termsLabel}</span>
        </label>
        {errors.terms && (
          <p id={`${id}-terms-err`} className={FIELD_ERROR}>
            {errors.terms}
          </p>
        )}
      </div>

      <p role="alert" className="text-sm text-danger empty:hidden">
        {formError}
      </p>

      <div className="flex flex-wrap gap-2">
        <button type="submit" className={BTN_PRIMARY} {...buttonProps}>
          {busy ? t.submitting : t.submit}
        </button>
        <button type="button" className={BTN} onClick={onCancel}>
          {t.cancel}
        </button>
      </div>
    </form>
  );
}

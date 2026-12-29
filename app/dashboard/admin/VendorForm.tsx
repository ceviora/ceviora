'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format, type Messages } from '@/app/lib/i18n/messages';
import {
  ALIAS_MAX,
  ALIAS_MIN,
  DISPLAY_NAME_MAX,
  MAX_ALIASES,
  MAX_DOMAINS,
  SLUG_MAX,
} from '@/app/lib/vendors/limits';
import { BTN, BTN_PRIMARY, INPUT, PANEL } from '../_shared/ui';
import { adminApi, type AdminApi } from './api';
import { Field, Group, useFocusRegistry } from './Field';
import {
  errorMessage,
  splitLines,
  type AdminVendor,
  type PlaybookStepItem,
  type SourceItem,
  type VendorBody,
} from './model';
import { SourceRows, StepRows } from './VendorRows';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ORDER = [
  'slug',
  'displayName',
  'aliases',
  'domains',
  'sources',
  'playbook',
] as const;
type Key = (typeof ORDER)[number];
type Errors = Partial<Record<Key, string>>;
type T = Messages['admin']['vendors'];

function aliasError(lines: string[], t: T): string | undefined {
  if (lines.length === 0) return t.errors.aliasesRequired;
  if (lines.length > MAX_ALIASES)
    return format(t.errors.aliasesTooMany, { max: MAX_ALIASES });
  for (const [i, line] of lines.entries()) {
    const length = Array.from(line.normalize('NFC')).length;
    if (length < ALIAS_MIN)
      return format(t.errors.aliasTooShort, { min: ALIAS_MIN, line: i + 1 });
    if (length > ALIAS_MAX)
      return format(t.errors.aliasTooLong, { max: ALIAS_MAX, line: i + 1 });
  }
  return undefined;
}

function domainsError(lines: string[], t: T): string | undefined {
  if (lines.length === 0) return t.errors.domainsRequired;
  return lines.length > MAX_DOMAINS
    ? format(t.errors.domainsTooMany, { max: MAX_DOMAINS })
    : undefined;
}

function slugError(slug: string, t: T): string | undefined {
  if (!slug) return t.errors.slugRequired;
  return slug.length > SLUG_MAX || !SLUG.test(slug)
    ? t.errors.slugInvalid
    : undefined;
}

function firstEmpty(
  items: { text?: string; url?: string }[],
  field: 'text' | 'url'
): number {
  return items.findIndex(item => !(item[field] ?? '').trim());
}

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields of `body` that differ from the vendor as loaded. A Json column the server could not parse (null) is
 * always sent: the editor has to give it a corrected value.
 */
export function changedFields(
  vendor: AdminVendor,
  body: VendorBody
): Partial<VendorBody> {
  const changes: Partial<VendorBody> = {};
  if (body.displayName !== vendor.displayName)
    changes.displayName = body.displayName;
  if (!sameJson(body.aliases, vendor.aliases)) changes.aliases = body.aliases;
  if (!sameJson(body.domains, vendor.domains)) changes.domains = body.domains;
  if (vendor.sources === null || !sameJson(body.sources, vendor.sources))
    changes.sources = body.sources;
  if (
    vendor.revokePlaybook === null ||
    !sameJson(body.revokePlaybook, vendor.revokePlaybook)
  )
    changes.revokePlaybook = body.revokePlaybook;
  return changes;
}

function formTitle(vendor: AdminVendor | null, t: T): string {
  return vendor
    ? format(t.formEditTitle, { name: vendor.displayName })
    : t.formCreateTitle;
}

function initialValues(vendor: AdminVendor | null) {
  return {
    slug: vendor?.slug ?? '',
    displayName: vendor?.displayName ?? '',
    aliases: (vendor?.aliases ?? []).join('\n'),
    domains: (vendor?.domains ?? []).join('\n'),
    // A stored Json value that did not parse is not carried over: the form starts empty and says so
    sources: vendor?.sources ?? [],
    playbook: vendor?.revokePlaybook ?? [],
  };
}

/** The columns of the stored vendor that did not pass their schema (the editor has to correct them). */
function storedProblems(vendor: AdminVendor | null, t: T): string[] {
  if (!vendor) return [];
  return [
    vendor.domainsValid ? null : t.invalidDomains,
    vendor.sources === null ? t.invalidSources : null,
    vendor.revokePlaybook === null ? t.invalidPlaybook : null,
  ].filter((v): v is string => v !== null);
}

function bodyOf(values: {
  displayName: string;
  aliases: string;
  domains: string;
  sources: SourceItem[];
  playbook: PlaybookStepItem[];
}): VendorBody {
  return {
    displayName: values.displayName.trim(),
    aliases: splitLines(values.aliases),
    domains: splitLines(values.domains),
    sources: values.sources.map(s => ({ url: s.url.trim(), kind: s.kind })),
    revokePlaybook: values.playbook.map(s => {
      const url = s.url?.trim();
      return url ? { text: s.text.trim(), url } : { text: s.text.trim() };
    }),
  };
}

export interface VendorFormProps {
  /** Null: create. Otherwise the vendor being edited (its slug cannot change). */
  vendor: AdminVendor | null;
  onSaved: (name: string) => void;
  onCancel: () => void;
  api?: Pick<AdminApi, 'createVendor' | 'updateVendor'>;
}

export default function VendorForm({
  vendor,
  onSaved,
  onCancel,
  api = adminApi,
}: VendorFormProps) {
  const { m } = useI18n();
  const t = m.admin.vendors;
  const id = useId();
  const [init] = useState(() => initialValues(vendor));
  const [slug, setSlug] = useState(init.slug);
  const [displayName, setDisplayName] = useState(init.displayName);
  const [aliases, setAliases] = useState(init.aliases);
  const [domains, setDomains] = useState(init.domains);
  const [sources, setSources] = useState<SourceItem[]>(init.sources);
  const [playbook, setPlaybook] = useState<PlaybookStepItem[]>(init.playbook);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  // aria-disabled while saving, so the Save button keeps the focus (WCAG 2.4.3); a failure puts nothing else in its way
  const { busy, run, buttonProps } = useBusyAction();
  const { register, focus } = useFocusRegistry();
  // The form opens above the list, away from the button that opened it ("Create" goes, "Edit" stays in its row): the
  // heading takes the focus, so the next Tab is the first field and a screen reader hears which vendor is edited and
  // any warning about its stored data, which comes before the fields (WCAG 2.4.3). Only when the form opens (it is
  // keyed by the vendor, so editing another one opens it again).
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const warnings = storedProblems(vendor, t);

  function validate(): Errors {
    const emptySource = firstEmpty(sources, 'url');
    const emptyStep = firstEmpty(playbook, 'text');
    const found: Errors = {
      slug: vendor ? undefined : slugError(slug, t),
      displayName: displayName.trim()
        ? undefined
        : t.errors.displayNameRequired,
      aliases: aliasError(splitLines(aliases), t),
      domains: domainsError(splitLines(domains), t),
      sources:
        emptySource < 0
          ? undefined
          : format(t.errors.sourceRequired, { n: emptySource + 1 }),
      playbook:
        emptyStep < 0
          ? undefined
          : format(t.errors.stepRequired, { n: emptyStep + 1 }),
    };
    for (const key of ORDER) if (!found[key]) delete found[key];
    return found;
  }

  async function send(body: VendorBody) {
    if (!vendor) return api.createVendor({ slug, ...body });
    const changes = changedFields(vendor, body);
    if (Object.keys(changes).length === 0) return null;
    return api.updateVendor(vendor.id, changes);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    setNotice('');
    const found = validate();
    setErrors(found);
    const first = ORDER.find(key => found[key]);
    if (first) return focus(first);
    const body = bodyOf({ displayName, aliases, domains, sources, playbook });
    await run(async () => {
      const result = await send(body);
      if (result === null) return setNotice(t.noChanges);
      if (result.ok) return onSaved(body.displayName);
      if (result.status === 409 || result.code === 'SLUG_TAKEN') {
        setErrors({ slug: t.errors.slugTaken });
        return focus('slug');
      }
      setFormError(errorMessage(result, t.errors));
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
        {formTitle(vendor, t)}
      </h2>

      {warnings.length > 0 && (
        <p
          role="status"
          className="rounded-md border border-warning/50 bg-warning-subtle px-3 py-2 text-sm text-fg"
        >
          {format(t.invalidStored, { fields: warnings.join(' / ') })}
        </p>
      )}

      {!vendor && (
        <Field
          id={`${id}-slug`}
          label={t.fieldSlug}
          hint={t.slugHint}
          error={errors.slug}
        >
          {props => (
            <input
              {...props}
              ref={register('slug')}
              value={slug}
              onChange={e => setSlug(e.target.value)}
              maxLength={SLUG_MAX}
              autoComplete="off"
              spellCheck={false}
              className={`${INPUT} font-mono`}
            />
          )}
        </Field>
      )}

      <Field
        id={`${id}-displayName`}
        label={t.fieldDisplayName}
        hint={t.displayNameHint}
        error={errors.displayName}
      >
        {props => (
          <input
            {...props}
            ref={register('displayName')}
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            maxLength={DISPLAY_NAME_MAX}
            className={INPUT}
          />
        )}
      </Field>

      <Field
        id={`${id}-aliases`}
        label={t.fieldAliases}
        hint={t.aliasesHint}
        error={errors.aliases}
      >
        {props => (
          <textarea
            {...props}
            ref={register('aliases')}
            value={aliases}
            onChange={e => setAliases(e.target.value)}
            rows={3}
            spellCheck={false}
            className={`${INPUT} py-1.5`}
          />
        )}
      </Field>

      <Field
        id={`${id}-domains`}
        label={t.fieldDomains}
        hint={t.domainsHint}
        error={errors.domains}
      >
        {props => (
          <textarea
            {...props}
            ref={register('domains')}
            value={domains}
            onChange={e => setDomains(e.target.value)}
            rows={3}
            spellCheck={false}
            className={`${INPUT} py-1.5 font-mono`}
          />
        )}
      </Field>

      <Group
        id={`${id}-sources`}
        legend={t.fieldSources}
        hint={t.sourcesHint}
        error={errors.sources}
        groupRef={register('sources')}
      >
        <SourceRows
          id={`${id}-src`}
          items={sources}
          invalid={!!errors.sources}
          onChange={setSources}
          focusAfterRemove={key => queueMicrotask(() => focus(key))}
          register={register}
        />
      </Group>

      <Group
        id={`${id}-playbook`}
        legend={t.fieldPlaybook}
        hint={t.playbookHint}
        error={errors.playbook}
        groupRef={register('playbook')}
      >
        <StepRows
          id={`${id}-step`}
          items={playbook}
          invalid={!!errors.playbook}
          onChange={setPlaybook}
          focusAfterRemove={key => queueMicrotask(() => focus(key))}
          register={register}
        />
      </Group>

      <p role="alert" className="text-sm text-danger">
        {formError}
      </p>
      <p role="status" className="text-sm text-fg-muted">
        {notice}
      </p>

      <div className="flex gap-2">
        <button type="submit" {...buttonProps} className={BTN_PRIMARY}>
          {busy ? t.saving : t.save}
        </button>
        <button type="button" onClick={onCancel} className={BTN}>
          {t.cancel}
        </button>
      </div>
    </form>
  );
}

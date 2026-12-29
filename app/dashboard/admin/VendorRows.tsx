'use client';

import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import {
  MAX_PLAYBOOK_STEPS,
  MAX_SOURCES,
  PLAYBOOK_TEXT_MAX,
} from '@/app/lib/vendors/limits';
import { BTN, INPUT } from '../_shared/ui';
import type { PlaybookStepItem, SourceItem } from './model';

type Register = (key: string) => (el: HTMLElement | null) => void;

interface RowsProps<T> {
  id: string;
  items: T[];
  invalid: boolean;
  onChange: (items: T[]) => void;
  /** Called with the key of the button that should take the focus after a row is removed. */
  focusAfterRemove: (key: string) => void;
  register: Register;
}

/** The source rows (URL + kind): add up to MAX_SOURCES, remove any. */
export function SourceRows({
  id,
  items,
  invalid,
  onChange,
  focusAfterRemove,
  register,
}: RowsProps<SourceItem>) {
  const { m } = useI18n();
  const t = m.admin.vendors;
  const set = (i: number, patch: Partial<SourceItem>) =>
    onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <>
      {items.map((source, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-64">
            <label htmlFor={`${id}-url-${i}`} className="sr-only">
              {t.sourceUrl} {i + 1}
            </label>
            <input
              id={`${id}-url-${i}`}
              value={source.url}
              onChange={e => set(i, { url: e.target.value })}
              placeholder="https://"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid && !source.url.trim() ? true : undefined}
              className={`${INPUT} font-mono`}
            />
          </div>
          <div>
            <label htmlFor={`${id}-kind-${i}`} className="sr-only">
              {t.sourceKind} {i + 1}
            </label>
            <select
              id={`${id}-kind-${i}`}
              value={source.kind}
              onChange={e =>
                set(i, { kind: e.target.value as SourceItem['kind'] })
              }
              className={INPUT}
            >
              <option value="rss">{t.sourceKindRss}</option>
              <option value="atom">{t.sourceKindAtom}</option>
            </select>
          </div>
          <button
            type="button"
            className={BTN}
            onClick={() => {
              onChange(items.filter((_, j) => j !== i));
              focusAfterRemove('addSource');
            }}
          >
            {format(t.removeSource, { n: i + 1 })}
          </button>
        </div>
      ))}
      <button
        type="button"
        ref={register('addSource')}
        className={BTN}
        disabled={items.length >= MAX_SOURCES}
        onClick={() => onChange([...items, { url: '', kind: 'rss' }])}
      >
        {t.addSource}
      </button>
    </>
  );
}

/** The playbook rows (text + optional URL): add up to MAX_PLAYBOOK_STEPS, remove any. */
export function StepRows({
  id,
  items,
  invalid,
  onChange,
  focusAfterRemove,
  register,
}: RowsProps<PlaybookStepItem>) {
  const { m } = useI18n();
  const t = m.admin.vendors;
  const set = (i: number, patch: Partial<PlaybookStepItem>) =>
    onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <>
      {items.map((step, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-64">
            <label htmlFor={`${id}-text-${i}`} className="sr-only">
              {t.playbookText} {i + 1}
            </label>
            <input
              id={`${id}-text-${i}`}
              value={step.text}
              onChange={e => set(i, { text: e.target.value })}
              maxLength={PLAYBOOK_TEXT_MAX}
              aria-invalid={invalid && !step.text.trim() ? true : undefined}
              className={INPUT}
            />
          </div>
          <div className="min-w-0 flex-1 basis-56">
            <label htmlFor={`${id}-url-${i}`} className="sr-only">
              {t.playbookUrl} {i + 1}
            </label>
            <input
              id={`${id}-url-${i}`}
              value={step.url ?? ''}
              onChange={e => set(i, { url: e.target.value })}
              placeholder="https://"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              className={`${INPUT} font-mono`}
            />
          </div>
          <button
            type="button"
            className={BTN}
            onClick={() => {
              onChange(items.filter((_, j) => j !== i));
              focusAfterRemove('addStep');
            }}
          >
            {format(t.removeStep, { n: i + 1 })}
          </button>
        </div>
      ))}
      <button
        type="button"
        ref={register('addStep')}
        className={BTN}
        disabled={items.length >= MAX_PLAYBOOK_STEPS}
        onClick={() => onChange([...items, { text: '' }])}
      >
        {t.addStep}
      </button>
    </>
  );
}

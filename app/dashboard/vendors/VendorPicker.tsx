'use client';

import { useState, type FormEvent } from 'react';
import { PlusIcon } from '@heroicons/react/16/solid';
import type { BusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { ADD_VENDORS_MAX } from '@/app/lib/vendors/limits';
import { BTN, BTN_PRIMARY, INPUT, LABEL, PANEL } from '../_shared/ui';
import type { VendorItem } from './model';

/** Whether what a person typed names the vendor: its name, slug, an alias (AWS, Jira) or a domain. `query` is lower case. */
export const matchesVendor = (v: VendorItem, query: string): boolean =>
  [v.displayName, v.slug, ...v.aliases, ...v.domains].some(s =>
    s.toLowerCase().includes(query)
  );

/**
 * Check the vendors the team uses and add them in one step. Narrowing the list keeps what was checked. There is no "check
 * all": removing is one at a time, and a vendor that is not used only adds noise to the notices.
 */
export default function VendorPicker({
  filterId,
  addable,
  inUse,
  watchOff,
  buttonProps,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  /** The id of the field that narrows the list: it takes the focus when the list opens */
  filterId: string;
  addable: VendorItem[];
  inUse: VendorItem[];
  watchOff: boolean;
  buttonProps: BusyAction['buttonProps'];
  /** The request is out: what was sent stays as it is on the screen */
  busy: boolean;
  /** Why the last try failed: said next to the button, the list can be many screens long */
  error: string | null;
  onSubmit: (vendorIds: string[], e: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}) {
  const { m } = useI18n();
  const t = m.vendors.picker;
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [find, setFind] = useState('');
  const query = find.trim().toLowerCase();
  const shown = query ? addable.filter(v => matchesVendor(v, query)) : addable;
  const used = query ? inUse.filter(v => matchesVendor(v, query)) : [];
  // One that was added elsewhere meanwhile is not on the list any more
  const chosen = addable.filter(v => checked.has(v.id)).map(v => v.id);
  const tooMany = chosen.length > ADD_VENDORS_MAX;

  const toggle = (vendorId: string) =>
    setChecked(before => {
      const next = new Set(before);
      if (!next.delete(vendorId)) next.add(vendorId);
      return next;
    });

  return (
    <form
      data-testid="vendor-picker"
      onSubmit={e => {
        e.preventDefault();
        if (chosen.length > 0 && !tooMany) onSubmit(chosen, e);
      }}
    >
      <fieldset className="min-w-0 space-y-3">
        <legend className="text-sm font-medium text-fg">{t.legend}</legend>
        <p className="text-sm text-fg-muted">
          {t.hint}
          {!watchOff && ` ${t.recentHint}`}
        </p>
        <div className="sm:max-w-xs">
          <label htmlFor={filterId} className={LABEL}>
            {t.findLabel}
          </label>
          <input
            id={filterId}
            type="search"
            autoComplete="off"
            className={`${INPUT} mt-1`}
            placeholder={m.vendors.findPlaceholder}
            value={find}
            onChange={e => setFind(e.target.value)}
            onKeyDown={e => {
              // Enter here narrows the list; it does not add what is checked
              if (e.key === 'Enter') e.preventDefault();
            }}
          />
          <p role="status" className="sr-only">
            {query && format(m.vendors.findCount, { n: shown.length })}
          </p>
        </div>
        {used.length > 0 && (
          <p data-testid="picker-in-use" className="text-sm text-fg-muted">
            {format(t.inUse, {
              names: used.map(v => v.displayName).join(t.separator),
            })}
          </p>
        )}
        {shown.length === 0 ? (
          <p className={`${PANEL} p-4 text-sm text-fg-muted`}>{t.noMatch}</p>
        ) : (
          <ul
            className={`${PANEL} grid py-1 sm:grid-cols-2 lg:grid-cols-3`}
            data-testid="picker-list"
          >
            {shown.map(v => (
              <li key={v.id} className="min-w-0">
                <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 text-sm text-fg hover:bg-raised">
                  {/* The margin keeps the focused box above the bar that sticks to the bottom (WCAG 2.4.11) */}
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 scroll-mb-52 lg:scroll-mb-32 accent-primary"
                    checked={checked.has(v.id)}
                    aria-disabled={busy || undefined}
                    onChange={() => {
                      if (!busy) toggle(v.id);
                    }}
                  />
                  <span className="min-w-0 break-words">{v.displayName}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      {/* Above the menu at the bottom of a narrow screen (app/dashboard/layout.tsx) */}
      <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom)+1px)] z-10 flex flex-wrap items-center gap-2 border-t border-line bg-canvas py-3 lg:bottom-0">
        <button
          type="submit"
          className={BTN_PRIMARY}
          disabled={chosen.length === 0 || tooMany}
          {...buttonProps}
        >
          <PlusIcon className="size-4" aria-hidden="true" />
          {format(t.submit, { n: chosen.length })}
        </button>
        <button
          type="button"
          className={BTN}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onClose();
          }}
        >
          {t.close}
        </button>
        {chosen.length > 0 && (
          <button
            type="button"
            className={BTN}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busy) return;
              setChecked(new Set());
              document.getElementById(filterId)?.focus();
            }}
          >
            {t.clear}
          </button>
        )}
        <p role="status" className="text-sm text-fg-muted">
          {tooMany
            ? format(t.tooMany, { max: ADD_VENDORS_MAX })
            : format(t.selected, { n: chosen.length })}
        </p>
        {error && (
          <p role="alert" className="basis-full text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}

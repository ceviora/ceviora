'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { LanguageIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { plural } from '@/app/lib/i18n/format';
import { LOCALES, LOCALE_LABELS, type Locale } from '@/app/lib/i18n/locale';
import { visibleNav } from './navigation';

interface PaletteItem {
  id: string;
  label: string;
  icon: typeof LanguageIcon;
  run: () => void;
}

/** 大文字小文字と全角半角を無視して部分一致で絞る。 */
export function matches(label: string, query: string): boolean {
  const q = query.trim().normalize('NFKC').toLowerCase();
  return q === '' || label.normalize('NFKC').toLowerCase().includes(q);
}

/**
 * ⌘K / Ctrl+K で開く移動用のパレット。メニューの画面への移動と言語の切り替えだけを持つ
 * （旧 CommandPalette は存在しないページへのリンクを持っていたので使わない）。
 */
export function NavigationPalette({
  open,
  onOpenChange,
  role,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: string | null | undefined;
}) {
  const router = useRouter();
  const { locale, m, setLocale } = useI18n();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const close = useCallback(() => {
    onOpenChange(false);
    setQuery('');
    setActive(0);
  }, [onOpenChange]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (open) close();
        else onOpenChange(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange, close]);

  const items = useMemo<PaletteItem[]>(() => {
    const nav = visibleNav(role).map(item => ({
      id: item.href,
      label: m.nav[item.key],
      icon: item.icon,
      run: () => router.push(item.href),
    }));
    const languages = LOCALES.filter(l => l !== locale).map((l: Locale) => ({
      id: `locale:${l}`,
      label: format(m.commands.switchLanguage, { language: LOCALE_LABELS[l] }),
      icon: LanguageIcon,
      run: () => setLocale(l),
    }));
    return [...nav, ...languages];
  }, [role, m, locale, router, setLocale]);

  const filtered = items.filter(item => matches(item.label, query));
  const current = Math.min(active, Math.max(filtered.length - 1, 0));

  const runItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  return (
    <Dialog open={open} onClose={close} className="relative z-50">
      <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
      <div className="fixed inset-0 overflow-y-auto p-4 pt-[15vh]">
        <DialogPanel className="mx-auto max-w-lg overflow-hidden rounded-lg border border-line bg-panel shadow-2xl">
          <DialogTitle className="sr-only">{m.nav.searchLabel}</DialogTitle>
          <div className="flex items-center gap-2 border-b border-line px-3">
            <MagnifyingGlassIcon
              className="size-4 shrink-0 text-fg-muted"
              aria-hidden="true"
            />
            <input
              autoFocus
              role="combobox"
              aria-expanded={filtered.length > 0}
              aria-controls={
                filtered.length > 0 ? 'navigation-palette-list' : undefined
              }
              aria-activedescendant={
                filtered[current]
                  ? `palette-${filtered[current].id}`
                  : undefined
              }
              aria-label={m.nav.searchLabel}
              placeholder={m.nav.search}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={event => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActive((current + 1) % Math.max(filtered.length, 1));
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActive(
                    (current - 1 + filtered.length) %
                      Math.max(filtered.length, 1)
                  );
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  runItem(filtered[current]);
                }
              }}
              className="h-11 w-full bg-transparent text-sm text-fg placeholder:text-fg-muted focus:outline-none"
            />
          </div>
          {/* 件数の変化を知らせる（WCAG 4.1.3）。囲みは常に描画し、中身だけを替える（後から現れる role=status は読まれないことがある） */}
          <div role="status">
            {filtered.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-fg-muted">
                {format(m.commands.noResults, { query })}
              </p>
            ) : (
              <span className="sr-only">
                {format(
                  plural(filtered.length, locale, {
                    one: m.commands.resultsOne,
                    other: m.commands.resultsOther,
                  }),
                  { count: String(filtered.length) }
                )}
              </span>
            )}
          </div>
          {filtered.length > 0 && (
            <ul
              id="navigation-palette-list"
              role="listbox"
              aria-label={m.nav.searchLabel}
              className="max-h-80 overflow-y-auto p-1"
            >
              {filtered.map((item, index) => {
                const Icon = item.icon;
                return (
                  <li
                    key={item.id}
                    id={`palette-${item.id}`}
                    role="option"
                    aria-selected={index === current}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => runItem(item)}
                    className={`flex h-10 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-sm ${
                      index === current ? 'bg-raised text-fg' : 'text-fg-muted'
                    }`}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    {item.label}
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
      </div>
    </Dialog>
  );
}

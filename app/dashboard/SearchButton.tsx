'use client';

import { MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import { useI18n } from '@/app/lib/i18n/I18nProvider';

/**
 * The top bar's button that opens the navigation palette.
 * It has no aria-label: its name is the visible text, which stays in the accessibility tree below sm (WCAG 2.5.3 Label in Name).
 * The ⌘K hint shows from md: at sm the bar is narrow and the hint would cut the label (WCAG 1.4.10).
 */
export function SearchButton({ onOpen }: { onOpen: () => void }) {
  const { m } = useI18n();
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-keyshortcuts="Meta+K Control+K"
      className="flex size-8 flex-none items-center justify-center gap-2 rounded-md border border-line bg-panel text-sm text-fg-muted transition-colors hover:border-line-strong hover:text-fg sm:h-8 sm:w-auto sm:min-w-0 sm:max-w-80 sm:flex-1 sm:justify-start sm:px-2.5"
    >
      <MagnifyingGlassIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only sm:not-sr-only sm:truncate">{m.nav.search}</span>
      <kbd
        aria-hidden="true"
        className="ml-auto hidden rounded border border-line px-1.5 font-mono text-[11px] text-fg-muted md:inline"
      >
        ⌘K
      </kbd>
    </button>
  );
}

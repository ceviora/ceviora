'use client';

import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { LOCALES, LOCALE_LABELS } from '@/app/lib/i18n/locale';

/** 狭い画面で見せる短い表記。 */
const SHORT_LABELS: Record<(typeof LOCALES)[number], string> = {
  ja: 'JA',
  en: 'EN',
};

/** 日本語 / English の切り替え。押せるボタン 2 つ（aria-pressed）で、今の言語を読み上げで分かるようにする。 */
export function LanguageSwitch({ className = '' }: { className?: string }) {
  const { locale, m, setLocale } = useI18n();
  return (
    <div
      role="group"
      aria-label={m.common.language}
      className={`inline-flex rounded-md border border-line p-0.5 ${className}`}
    >
      {LOCALES.map(option => {
        const selected = option === locale;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={selected}
            lang={option}
            onClick={() => !selected && setLocale(option)}
            className={`h-7 rounded px-2.5 text-xs transition-colors ${
              selected
                ? 'bg-raised font-medium text-fg'
                : 'text-fg-muted hover:text-fg'
            }`}
          >
            {/* 狭い画面では JA / EN を見せ、名前は見えている文字で始める（WCAG 2.5.3。例: 「JA 日本語」） */}
            <span className="sm:hidden">{SHORT_LABELS[option]}</span>
            <span className="sr-only sm:not-sr-only">
              {LOCALE_LABELS[option]}
            </span>
          </button>
        );
      })}
    </div>
  );
}

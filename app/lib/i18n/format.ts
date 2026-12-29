import type { Locale } from './locale';

/** 画面の日時の表示。言語に合わせ、値が無いか日付でなければ null。 */
export function formatDateTime(
  iso: string | null | undefined,
  locale: Locale,
  options: { timeZone?: string } = {}
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...options,
  });
}

/** 画面の日付だけの表示（時刻なし）。値が無いか日付でなければ null。 */
export function formatDate(
  iso: string | null | undefined,
  locale: Locale
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString(locale, { dateStyle: 'medium' });
}

/** 件数で文言を選ぶ（英語の 1 件と複数件）。日本語は区別しないので one と other に同じ文を置く。 */
export function plural(
  count: number,
  locale: Locale,
  forms: { one: string; other: string }
): string {
  return new Intl.PluralRules(locale).select(count) === 'one'
    ? forms.one
    : forms.other;
}

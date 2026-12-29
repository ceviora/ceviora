/**
 * 画面の言語。既定は英語で、日本語に切り替えられる（User 判断 2026-11-22。対象を世界に広げるため。2026-11-13 の「既定は日本語」を置き換える）。
 * 選んだ言語は cookie に覚え、サーバー（RSC）とクライアントの両方が同じ値で描画する。
 * Isomorphic: no server-only or browser-only imports here.
 */
export const LOCALES = ['ja', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';
export const LOCALE_COOKIE = 'ceviora_locale';
const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export const LOCALE_LABELS: Record<Locale, string> = {
  ja: '日本語',
  en: 'English',
};

export function isLocale(value: unknown): value is Locale {
  return (
    typeof value === 'string' && (LOCALES as readonly string[]).includes(value)
  );
}

/** cookie の値は利用者が書き換えられるので、知らない値は既定に倒す。 */
export function parseLocale(value: unknown): Locale {
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

/**
 * The language to draw with: the cookie the person set wins; without a usable cookie, the language the operator chose
 * for the server (`CEVIORA_DEFAULT_LOCALE`, which `./ceviora setup` and `./ceviora demo` write); without that, or when
 * it is not one of LOCALES, English. A value nobody can type into a cookie by accident never decides anything.
 */
export function resolveLocale(
  cookieValue: unknown,
  serverDefault: unknown
): Locale {
  if (isLocale(cookieValue)) return cookieValue;
  return isLocale(serverDefault) ? serverDefault : DEFAULT_LOCALE;
}

/** `document.cookie` に代入する文字列。言語は秘密ではないので HttpOnly にはしない（クライアントが書く）。 */
export function serializeLocaleCookie(locale: Locale, secure: boolean): string {
  return [
    `${LOCALE_COOKIE}=${locale}`,
    'Path=/',
    `Max-Age=${LOCALE_COOKIE_MAX_AGE}`,
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

import { cookies } from 'next/headers';
import { LOCALE_COOKIE, resolveLocale, type Locale } from './locale';
import { getMessages, type Messages } from './messages';

/** The operator's choice of the first language (read at each call, never at import). Unset or unknown: English. */
const SERVER_DEFAULT_LOCALE_ENV = 'CEVIORA_DEFAULT_LOCALE';

/**
 * Server Component / Route Handler で、利用者が選んだ言語を読む。cookie が優先で、無ければ環境変数の既定
 * （`CEVIORA_DEFAULT_LOCALE`）、それも無ければ英語。client へは layout が initialLocale として渡すので、hydration は食い違わない。
 */
export async function getLocale(): Promise<Locale> {
  const store = await cookies();
  return resolveLocale(
    store.get(LOCALE_COOKIE)?.value,
    process.env[SERVER_DEFAULT_LOCALE_ENV]
  );
}

export async function getServerMessages(): Promise<{
  locale: Locale;
  m: Messages;
}> {
  const locale = await getLocale();
  return { locale, m: getMessages(locale) };
}

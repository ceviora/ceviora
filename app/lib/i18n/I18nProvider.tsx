'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';
import { DEFAULT_LOCALE, serializeLocaleCookie, type Locale } from './locale';
import { getMessages, type Messages } from './messages';

interface I18nValue {
  locale: Locale;
  m: Messages;
  setLocale: (locale: Locale) => void;
}

const I18nContext = createContext<I18nValue | null>(null);

/**
 * 言語はサーバーが cookie から決めて initialLocale で渡す（最初の描画をサーバーとそろえ、hydration の
 * 食い違いを出さない）。切り替えたら cookie を書き、router.refresh() で Server Component も描き直す。
 */
export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  // 別のタブで言語を変えた後の refresh や遷移で、サーバーが渡す値が変わったら追従する
  // （effect で setState せず、描画中に前の値と比べて合わせる。React の推奨の形）
  const [prevInitial, setPrevInitial] = useState<Locale>(initialLocale);
  if (initialLocale !== prevInitial) {
    setPrevInitial(initialLocale);
    setLocaleState(initialLocale);
  }

  const setLocale = useCallback(
    (next: Locale) => {
      document.cookie = serializeLocaleCookie(
        next,
        window.location.protocol === 'https:'
      );
      document.documentElement.lang = next;
      setLocaleState(next);
      router.refresh();
    },
    [router]
  );

  const value = useMemo<I18nValue>(
    () => ({ locale, m: getMessages(locale), setLocale }),
    [locale, setLocale]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Like useI18n, but outside an I18nProvider it gives the default locale instead of throwing: for a component that
 * must render even when the tree above it has failed (the error boundary).
 */
export function useI18nOrDefault(): Pick<I18nValue, 'locale' | 'm'> {
  const value = useContext(I18nContext);
  return value ?? { locale: DEFAULT_LOCALE, m: getMessages(DEFAULT_LOCALE) };
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n must be used within an I18nProvider');
  return value;
}

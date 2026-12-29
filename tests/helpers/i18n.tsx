import type { ReactNode } from 'react';
import { I18nProvider } from '@/app/lib/i18n/I18nProvider';
import type { Locale } from '@/app/lib/i18n/locale';

/**
 * RTL の `wrapper` に渡す。I18nProvider は next/navigation の useRouter を使うので、使うテストは
 * `vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))` で useRouter を差し替える。
 */
export function i18nWrapper(locale: Locale = 'ja') {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <I18nProvider initialLocale={locale}>{children}</I18nProvider>;
  };
}

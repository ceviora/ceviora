import type { Metadata, Viewport } from 'next';
import { connection } from 'next/server';
import { Inter } from 'next/font/google';
import { Providers } from './providers';
import { I18nProvider } from './lib/i18n/I18nProvider';
import { DemoModeProvider } from './lib/demo-mode-context';
import { isDemoMode } from './lib/demo-mode';
import { getMessages } from './lib/i18n/messages';
import { getLocale } from './lib/i18n/server';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

export async function generateMetadata(): Promise<Metadata> {
  const { common } = getMessages(await getLocale());
  return {
    title: {
      default: `${common.appName} — ${common.appTagline}`,
      template: `%s — ${common.appName}`,
    },
    description: common.appDescription,
    manifest: '/manifest.json',
    icons: {
      icon: [
        { url: '/favicon.svg', type: 'image/svg+xml' },
        { url: '/favicon.ico', sizes: '32x32' },
      ],
      apple: '/apple-touch-icon.png',
    },
  };
}

export const viewport: Viewport = {
  // Paper and the dark canvas (globals.css: --color-canvas in each theme)
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f7f5f0' },
    { media: '(prefers-color-scheme: dark)', color: '#041621' },
  ],
  colorScheme: 'light dark',
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // proxy.ts sends a per-request CSP nonce. A nonce can only be embedded in HTML rendered for that
  // request, so every page must render dynamically (statically prerendered pages would have their
  // scripts blocked by the CSP). https://nextjs.org/docs/app/guides/content-security-policy
  await connection();
  const locale = await getLocale();

  return (
    <html lang={locale} className={inter.variable}>
      <body>
        <I18nProvider initialLocale={locale}>
          <DemoModeProvider enabled={isDemoMode()}>
            <Providers>{children}</Providers>
          </DemoModeProvider>
        </I18nProvider>
      </body>
    </html>
  );
}

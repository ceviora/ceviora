import { Suspense } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { BrandLockup } from '@/app/components/brand/BrandLockup';
import LoginForm from './components/login-form';
import { LanguageSwitch } from '@/app/components/navigation/LanguageSwitch';
import { getServerMessages } from '@/app/lib/i18n/server';
import { hasRefreshableSession, isSignedIn } from './session';
import { readSessionCookie } from '@/app/api/_lib/auth/session-cookie';
import { afterSignInPath } from './next';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/login');

// Server Component - SSR enabled
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Already signed in: the same cookie as proxy.ts and the same check as the API. An expired, invalid or revoked token
  // stays on this page (otherwise /login and /dashboard would send each other back and forth, or the dashboard would
  // open with every API call refused)
  const cookieStore = await cookies();
  // (an expired access token with a refresh token that still verifies counts, as in proxy.ts: the dashboard renews it)
  if (
    (await isSignedIn(readSessionCookie(cookieStore, 'access_token'))) ||
    hasRefreshableSession(readSessionCookie(cookieStore, 'refresh_token'))
  ) {
    redirect(afterSignInPath(await searchParams));
  }

  // URL の ?error= は表示しない（誰でも好きな文を画面に出せてしまうため。リダイレクトで error を付けるコードも無い）
  const { m } = await getServerMessages();

  return (
    <div className="relative min-h-screen bg-canvas">
      <div className="absolute right-4 top-4 z-20">
        <LanguageSwitch />
      </div>

      {/* Main Content */}
      <main className="relative z-10 flex items-center justify-center min-h-screen px-4 py-12">
        <div className="w-full max-w-md">
          {/* Logo/Brand Section */}
          <div className="text-center mb-8">
            <div className="inline-flex">
              <BrandLockup size="lg" />
            </div>
            <p className="mt-3 text-sm text-fg-muted">{m.auth.tagline}</p>
          </div>

          <div className="rounded-2xl border border-line bg-panel p-8 shadow-sm">
            <h1 className="text-2xl font-semibold text-fg mb-6">
              {m.auth.heading}
            </h1>

            {/* SSR-rendered form with Client Component for interactivity */}
            <Suspense
              fallback={
                <div className="space-y-5">
                  <div className="animate-pulse bg-raised h-12 rounded-xl"></div>
                  <div className="animate-pulse bg-raised h-12 rounded-xl"></div>
                  <div className="animate-pulse bg-primary/60 h-14 rounded-xl"></div>
                </div>
              }
            >
              <LoginForm />
            </Suspense>
          </div>
        </div>
      </main>
    </div>
  );
}

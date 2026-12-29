import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { BrandLockup } from '@/app/components/brand/BrandLockup';
import { LanguageSwitch } from '@/app/components/navigation/LanguageSwitch';
import { getServerMessages } from '@/app/lib/i18n/server';
import { format } from '@/app/lib/i18n/messages';
import { formatDateTime } from '@/app/lib/i18n/format';
import { readSessionCookie } from '@/app/api/_lib/auth/session-cookie';
import { resolveUserFromToken } from '@/app/api/_lib/auth/user-resolution';
import { previewInvitation } from '@/app/lib/teams/invitation-response';
import { InvitationActions } from './InvitationActions';
import { SessionRenewer } from './SessionRenewer';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const dynamic = 'force-dynamic';

// The link carries a bearer token in its query: no referrer to anyone, no search index
export async function generateMetadata(): Promise<Metadata> {
  return {
    ...(await pageMetadata('/teams/accept-invitation')),
    referrer: 'no-referrer',
    robots: { index: false, follow: false },
  };
}

/**
 * The page the invitation email links to. Opening it changes nothing (a mail scanner opens links): it shows the team and
 * the role to the invited account only, and the buttons POST to /api/teams/invitations/{accept,decline}. It needs a
 * session (the way back to this link is kept through the login) and, for anyone but the invited account, shows nothing
 * about the invitation.
 */
export default async function AcceptInvitationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = params['token'];
  const token = typeof raw === 'string' && raw.length <= 256 ? raw : '';
  const { locale, m } = await getServerMessages();
  const t = m.invitation;

  const cookieStore = await cookies();
  const access = readSessionCookie(cookieStore, 'access_token');
  const resolution = access ? await resolveUserFromToken(access) : null;

  let body: React.ReactNode;
  if (!resolution?.ok) {
    // No valid access token: the browser renews the session, or goes to the login with the way back to this link. (The
    // refresh cookie is not read here: only the places in ADR-0027 read it.)
    body = <SessionRenewer />;
  } else {
    const preview = token
      ? await previewInvitation(token, resolution.user.id)
      : ({ kind: 'not-found' } as const);
    if (preview.kind === 'ready') {
      // Once the invitation is answered, "you are invited" and its expiry are no longer true: they go (InvitationActions
      // marks the answer with `data-answered`)
      body = (
        <div className="group space-y-4">
          <p className="text-sm text-fg group-has-[[data-answered]]:hidden">
            {format(t.lead, {
              team: preview.teamName,
              role: m.teamSettings.roles[preview.role],
            })}
          </p>
          <p className="text-sm text-fg-muted group-has-[[data-answered]]:hidden">
            {format(t.expires, {
              date:
                formatDateTime(preview.expiresAt.toISOString(), locale, {
                  timeZone: 'UTC',
                }) ?? '',
            })}
          </p>
          <InvitationActions
            key="ready"
            mode="ready"
            token={token}
            teamName={preview.teamName}
          />
        </div>
      );
    } else {
      const unverified = preview.kind === 'email-unverified';
      body = (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold text-fg">
            {unverified ? t.unverified : t.unusable}
          </h2>
          <p className="text-sm text-fg-muted">
            {unverified ? t.unverifiedHint : t.unusableHint}
          </p>
          <InvitationActions
            key={unverified ? 'unverified' : 'unusable'}
            mode={unverified ? 'unverified' : 'unusable'}
            token={token}
          />
        </div>
      );
    }
  }

  return (
    <div className="relative min-h-screen bg-canvas">
      {/* In a landmark (the banner), like the rest of the page */}
      <header className="absolute right-4 top-4 z-20">
        <LanguageSwitch />
      </header>
      <main className="relative z-10 flex min-h-screen items-center justify-center px-4 py-12">
        <div className="w-full max-w-md">
          <div className="mb-8 text-center">
            <BrandLockup size="lg" />
          </div>
          <div className="rounded-2xl border border-line bg-panel p-8 shadow-sm">
            <h1 className="mb-6 text-2xl font-semibold text-fg">{t.heading}</h1>
            {body}
          </div>
        </div>
      </main>
    </div>
  );
}

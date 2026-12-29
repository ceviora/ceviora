/**
 * POST /api/github/install/start  { teamId, flow? }  begin installing the GitHub App for a team (ADR-0026 §2)
 *
 * `flow: 'install'` (the default) sends the browser to GitHub's install screen. `flow: 'authorize'` is for an account
 * that already has the App: GitHub's install URL would only show the installation's settings and never come back, so
 * the browser goes to the user authorization alone (the callback then picks the installation from the user's token).
 *
 * Team OWNER / ADMIN, user session only (the cookie is accepted for a same-origin request only). Returns the GitHub
 * URL to send the browser to; the raw state is also set in an HttpOnly cookie so the callback can tie the return to
 * this browser. The database keeps only the state's hash.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/app/lib/prisma';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import { appSlug, oauthCredentials } from '@/app/lib/github/config';
import { INSTALL_FLOWS, startInstall } from '@/app/lib/github/install';
import {
  STATE_COOKIE_MAX_AGE_SECONDS,
  stateCookieName,
  stateCookieOptions,
} from '@/app/lib/github/state-cookie';

export const dynamic = 'force-dynamic';

const StartSchema = z
  .object({ teamId: z.uuid(), flow: z.enum(INSTALL_FLOWS).default('install') })
  .strict();

export const POST = rateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const slug = appSlug();
  const oauth = oauthCredentials();
  // The callback cannot finish without the OAuth client: do not start what cannot end (= installConfigured())
  if (!slug || !oauth)
    return json(
      { error: 'GitHub App is not configured', code: 'NOT_CONFIGURED' },
      503
    );
  const input = await parseBody(request, StartSchema);
  if (!input) return badRequest();
  try {
    const started = await startInstall(
      prisma,
      auth.user.id,
      input.teamId,
      auditContext(request, auth.user),
      new Date(),
      input.flow
    );
    if (started === 'not-found') return notFound();
    if (started === 'forbidden') return forbidden();
    const state = encodeURIComponent(started.state);
    // No redirect_uri: GitHub uses the App's own callback URL, the same one the install comes back to
    const url =
      input.flow === 'authorize'
        ? `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(oauth.clientId)}&state=${state}`
        : `https://github.com/apps/${slug}/installations/new?state=${state}`;
    const response = NextResponse.json(
      { url },
      { status: 200, headers: { 'cache-control': 'no-store' } }
    );
    response.cookies.set(
      stateCookieName(),
      started.state,
      stateCookieOptions(STATE_COOKIE_MAX_AGE_SECONDS)
    );
    return response;
  } catch (error) {
    return serverError(
      'Starting a GitHub App install failed',
      error,
      auth.user.id
    );
  }
});

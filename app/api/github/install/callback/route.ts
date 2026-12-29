/**
 * GET /api/github/install/callback  where GitHub sends the browser after the install (ADR-0026 §2)
 *
 * Needs a Ceviora session; without one the browser goes to the login page and then back to the connection page (303).
 * The query (`code`, `state`, `installation_id`) is secret material: it is never logged, and every answer is a 303 to
 * a URL without it (only a result code), with `Referrer-Policy: no-referrer`. No JSON is returned for an outcome:
 * "already connected to another team" is `?github_install=already-connected` and overwrites nothing. The whole
 * callback has a 15 second deadline.
 *
 * Without `installation_id` and without `setup_action` the arrival is the user authorization alone (`flow:
 * 'authorize'` at the start; the state of an install does not match it). Anything else without `installation_id` is
 * refused, except an organization member's request for approval. `error=access_denied` (the user declined on
 * GitHub's authorization page) is its own result and spends nothing.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/app/lib/prisma';
import {
  authenticate,
  auditContext,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import { recordAudit } from '@/app/lib/supply-chain/management';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import * as webClient from '@/app/lib/github/web-client';
import {
  CONNECT_PAGE,
  INSTALLATION_ID_PATTERN,
  STATE_PATTERN,
  handleCallback,
  type CallbackResult,
  type CallbackTarget,
  type InstallResultCode,
} from '@/app/lib/github/install';
import {
  stateCookieName,
  stateCookieOptions,
} from '@/app/lib/github/state-cookie';

export const dynamic = 'force-dynamic';

const CALLBACK_DEADLINE_MS = 15_000;

const QuerySchema = z.object({
  state: z.string().regex(STATE_PATTERN),
  code: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9._-]+$/),
  installation_id: z.string().regex(INSTALLATION_ID_PATTERN).optional(),
});

/** Recorded with the arrival (a fixed set, so nothing of the query is copied). */
const SETUP_ACTIONS = ['install', 'update', 'request'] as const;
/** `none`: GitHub sent no setup_action (the user authorization alone). */
type SetupAction = (typeof SETUP_ACTIONS)[number] | 'none' | 'other';
const setupActionOf = (raw: string | null): SetupAction =>
  raw === null ? 'none' : (SETUP_ACTIONS.find(a => a === raw) ?? 'other');

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} as const;

/** The state cookie is single use: every answer clears it. */
function clearStateCookie(response: NextResponse): NextResponse {
  response.cookies.set(stateCookieName(), '', stateCookieOptions(0));
  return response;
}

/** A relative Location (valid for a 303) keeps the origin the browser already uses. */
function seeOther(location: string): NextResponse {
  return clearStateCookie(
    new NextResponse(null, {
      status: 303,
      headers: { ...BASE_HEADERS, location },
    })
  );
}

/** Only the code and Ceviora's own ids (a team, an installation row) go back in the URL. */
const redirectTo = (result: CallbackResult | InstallResultCode) => {
  const { code, teamId, installationId }: CallbackResult =
    typeof result === 'string' ? { code: result } : result;
  const query = new URLSearchParams({ github_install: code });
  if (teamId) query.set('team', teamId);
  if (installationId) query.set('installation', installationId);
  return seeOther(`${CONNECT_PAGE}?${query}`);
};

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) {
    return auth.response.status === 401
      ? seeOther(
          `/login?next=${encodeURIComponent(`${CONNECT_PAGE}?github_install=session-expired`)}`
        )
      : clearStateCookie(auth.response);
  }
  const audit = auditContext(request, auth.user);
  const params = request.nextUrl.searchParams;
  const setupAction = setupActionOf(params.get('setup_action'));
  const parsed = QuerySchema.safeParse({
    state: params.get('state') ?? undefined,
    code: params.get('code') ?? undefined,
    installation_id: params.get('installation_id') ?? undefined,
  });
  try {
    // H2 milestone: the callback arrived (ids and counts only)
    await recordAudit(
      prisma,
      audit,
      GITHUB_AUDIT_ACTIONS.installCallback,
      'github_install',
      auth.user.id,
      { wellFormed: parsed.success, setupAction }
    );
    // An organization admin has to approve the install: nothing to bind yet
    if (setupAction === 'request' && !params.has('installation_id'))
      return redirectTo('approval-requested');
    if (params.get('error') === 'access_denied') return redirectTo('cancelled');
    if (!parsed.success) return redirectTo('invalid-request');
    const installationId = parsed.data.installation_id;
    // Without an installation id only the user authorization alone may go on (it sends no setup_action)
    if (installationId === undefined && setupAction !== 'none')
      return redirectTo('invalid-request');
    const target: CallbackTarget =
      installationId === undefined
        ? { flow: 'authorize' }
        : { flow: 'install', installationId };
    const code = await handleCallback(
      prisma,
      webClient,
      {
        userId: auth.user.id,
        state: parsed.data.state,
        code: parsed.data.code,
        target,
        cookieState: request.cookies.get(stateCookieName())?.value ?? null,
        signal: AbortSignal.timeout(CALLBACK_DEADLINE_MS),
      },
      audit,
      new Date()
    );
    return redirectTo(code);
  } catch (error) {
    return clearStateCookie(
      serverError('GitHub install callback failed', error, auth.user.id)
    );
  }
});

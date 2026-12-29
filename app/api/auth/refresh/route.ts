import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import {
  issueAuthTokens,
  setAuthCookies,
  verifyRefreshSession,
} from '@/app/api/_lib/auth';
import type { RefreshSessionClaims } from '@/app/api/_lib/auth/token-claims';
import {
  describeCrossOrigin,
  isJsonContentType,
  isSameOriginRequest,
} from '@/app/api/_lib/auth/same-origin';
import {
  expiredSessionCookies,
  readSessionCookie,
} from '@/app/api/_lib/auth/session-cookie';
import {
  findSession,
  revokeSession,
  signOutSession,
  rotateSession,
  type SessionRow,
} from '@/app/api/_lib/auth/session-store';
import {
  canSignRefreshToken,
  classifySession,
  classifyStaleJti,
} from '@/app/api/_lib/auth/refresh-decision';
import { clockAfterRevocation } from '@/app/api/_lib/auth/revocation-wait';
import { resolveUserWithCutoff } from '@/app/api/_lib/auth/user-resolution';
import {
  countRefresh,
  countRefreshWaited,
} from '@/app/api/_lib/auth/refresh-metrics';
import { rateLimiter } from '@/app/api/_lib/middleware/rateLimiter';
import { disconnectUserSockets } from '@/app/lib/auth/socket-identity';
import { authLogger } from '@/app/lib/monitoring/logger';

// Force Node.js runtime (JWT, Prisma)
export const runtime = 'nodejs';

/**
 * POST /api/auth/refresh (ADR-0027): replace the session cookies from the refresh cookie.
 *
 * The refresh cookie is the only credential read (never a Bearer header). The body is not read at all: the client
 * sends `{}` only to make the request non-"simple" (application/json needs a CORS preflight from another origin).
 *
 *   200 { ok: true }   new access + refresh cookies (the refresh token is rotated)
 *   401                no cookie (nothing is cleared), or the token or its session is no good (both cookies cleared)
 *   409                the PREVIOUS token, presented within seconds of the rotation: the loser of a concurrent
 *                      request. Cookies untouched; the client retries shortly with the cookies the winner set
 *   423 ACCOUNT_LOCKED the user is locked: cookies and session untouched (the lock ends by itself)
 *   429 / 503          rate limited / database down: cookies untouched (a transient failure must not sign anyone out)
 */

function unauthorized(error: string): NextResponse {
  const response = NextResponse.json({ error }, { status: 401 });
  // a 401 that refuses a token always clears both cookies (both names of each), so the browser stops presenting it
  for (const { name, value, options } of expiredSessionCookies()) {
    response.cookies.set(name, value, options);
  }
  return response;
}

const raced = () => {
  countRefresh('raced');
  return NextResponse.json({ error: 'refresh raced' }, { status: 409 });
};

const unavailable = () => {
  countRefresh('error');
  return NextResponse.json({ error: 'Service unavailable' }, { status: 503 });
};

/** Origin, content type, the cookie's presence and the rate limit, in this order; a response ends the request. */
async function precheck(
  request: NextRequest
): Promise<{ response: NextResponse } | { token: string }> {
  // Same-origin first (proxy.ts checks too, but a percent-encoded path can get past its string match): this route
  // mints a session, so a cross-site request must not reach the database
  if (!isSameOriginRequest(request)) {
    authLogger.warn(
      'Cross-origin refresh refused',
      describeCrossOrigin(request)
    );
    return {
      response: NextResponse.json(
        { error: 'Forbidden', code: 'CROSS_ORIGIN_REQUEST' },
        { status: 403 }
      ),
    };
  }
  if (!isJsonContentType(request)) {
    return {
      response: NextResponse.json(
        { error: 'Content-Type must be application/json' },
        { status: 415 }
      ),
    };
  }
  // No cookie: nothing to refresh and nothing to clear. Before the limiter, so a request without a credential does
  // not use up the address's allowance
  const token = readSessionCookie(await cookies(), 'refresh_token');
  if (!token) {
    countRefresh('none');
    return {
      response: NextResponse.json(
        { error: 'No refresh token' },
        { status: 401 }
      ),
    };
  }
  const limited = await rateLimiter(request);
  return limited ? { response: limited } : { token };
}

/** The session row of the claims, or the response that refuses them. */
async function sessionFor(
  claims: RefreshSessionClaims,
  now: Date
): Promise<{ response: NextResponse } | { session: SessionRow }> {
  const session = await findSession(claims.sid);
  const verdict = classifySession(session, claims.sub, now);
  if (verdict !== 'ok' || !session) {
    countRefresh(verdict === 'revoked' ? 'revoked' : 'invalid');
    return { response: unauthorized('Invalid refresh token') };
  }
  return { session };
}

/**
 * A user who may not refresh (deleted, password changed since, locked, lookup failed) as a response; otherwise the user
 * and its `tokensValidAfter`.
 */
async function refuseUser(
  claims: RefreshSessionClaims,
  session: SessionRow,
  now: Date
) {
  const { resolution, tokensValidAfter } = await resolveUserWithCutoff(
    claims.sub,
    claims.iat
  );
  if (resolution.ok === true)
    return { user: resolution.user, tokensValidAfter };
  if (resolution.reason === 'unavailable') return { response: unavailable() };
  if (resolution.reason === 'user-locked') {
    // The lock ends by itself: the session stays, the cookies stay, and the client is told why (not "signed out")
    countRefresh('locked');
    return {
      response: NextResponse.json(
        { error: 'Account is temporarily locked', code: 'ACCOUNT_LOCKED' },
        { status: 423 }
      ),
    };
  }
  // A deleted user or a password changed after this token ends the session
  await revokeSession(session.id, session.userId, now);
  countRefresh('revoked');
  authLogger.warn('Refresh refused', {
    userId: claims.sub,
    reason: resolution.reason,
  });
  return { response: unauthorized('Invalid refresh token') };
}

/** A jti that is not the current one: the loser of a race (409) or a replay (the session ends). */
async function staleJtiResponse(
  verdict: 'raced' | 'reuse',
  session: SessionRow,
  now: Date
): Promise<NextResponse> {
  // The PREVIOUS token within seconds of the rotation is the loser of a concurrent request (two tabs): the winner
  // has the new cookies, so do not revoke. Every other stale token is a replay of a rotated-away one: end the session.
  if (verdict === 'raced') return raced();
  // A replay may mean the token was stolen: the access tokens issued so far end too (logout does not do this)
  await signOutSession(session.id, session.userId, now);
  disconnectUserSockets(session.userId);
  countRefresh('reuse');
  authLogger.warn('Refresh token reuse: session revoked', {
    userId: session.userId,
  });
  return unauthorized('Invalid refresh token');
}

/** The compare-and-set lost: a concurrent refresh (409), or the session ended meanwhile (401). */
async function lostRotationResponse(
  claims: RefreshSessionClaims,
  now: Date
): Promise<NextResponse> {
  const row = await findSession(claims.sid);
  const verdict = classifySession(row, claims.sub, now);
  if (verdict === 'ok') return raced();
  countRefresh(verdict);
  return unauthorized('Invalid refresh token');
}

/**
 * The time to sign the new tokens at, or the response that refuses the refresh. A sign-out in this same second would
 * reject an access token signed now (iat has one-second resolution), so this waits for the next second (one second at
 * most; iat is not moved). No transaction or lock is open here. A session signed out during the wait loses the
 * compare-and-set in the route. The session may have ended, or be too close to its absolute expiry to sign a refresh
 * token, by the time this returns: 401, not a signing failure.
 */
async function signingTime(
  claims: RefreshSessionClaims,
  session: SessionRow,
  tokensValidAfter: Date | null | undefined
): Promise<{ signedAt: Date } | { response: NextResponse }> {
  const { at: signedAt, waited } = await clockAfterRevocation(tokensValidAfter);
  if (waited) {
    countRefreshWaited();
    if (classifySession(session, claims.sub, signedAt) !== 'ok')
      return { response: await lostRotationResponse(claims, signedAt) };
  }
  if (!canSignRefreshToken(session.expiresAt, signedAt)) {
    countRefresh('invalid');
    return { response: unauthorized('Invalid refresh token') };
  }
  return { signedAt };
}

export async function POST(request: NextRequest) {
  const now = new Date();
  try {
    const pre = await precheck(request);
    if ('response' in pre) return pre.response;
    const claims = verifyRefreshSession(pre.token);
    if (!claims) {
      countRefresh('invalid');
      return unauthorized('Invalid refresh token');
    }
    const found = await sessionFor(claims, now);
    if ('response' in found) return found.response;
    const { session } = found;
    const refused = await refuseUser(claims, session, now);
    if ('response' in refused) return refused.response;

    const verdict = classifyStaleJti(claims.jti, session, now);
    if (verdict !== 'current') return staleJtiResponse(verdict, session, now);

    const timed = await signingTime(claims, session, refused.tokensValidAfter);
    if ('response' in timed) return timed.response;
    const { signedAt } = timed;
    // Sign first, rotate second: a signing failure (a key problem) cannot follow a rotation that nobody got the
    // token for. When the compare-and-set loses, the signed tokens are dropped
    const payload = {
      sub: refused.user.id,
      email: refused.user.email,
      role: refused.user.role,
    };
    const next = {
      id: session.id,
      jti: randomUUID(),
      expiresAt: session.expiresAt,
    };
    const tokens = issueAuthTokens(payload, next, signedAt);
    if (!(await rotateSession(session.id, claims.jti, next.jti, signedAt)))
      return lostRotationResponse(claims, signedAt);
    await setAuthCookies(payload, { session: next, now: signedAt, tokens });
    countRefresh('ok');
    return NextResponse.json({ ok: true });
  } catch (error) {
    // The database (or a key problem): not an answer about the token, so the cookies stay
    authLogger.error('Refresh error', {}, error as Error);
    return unavailable();
  }
}

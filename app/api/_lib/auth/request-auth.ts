import { NextResponse, type NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { SAFE_METHODS, isSameOriginRequest } from './same-origin';
import { hasRequiredRole } from './roles';
import {
  readSessionCookie,
  readSessionCookieFromHeader,
} from './session-cookie';
import {
  resolveUserFromToken,
  type RequestUser,
  type UserResolution,
  type UserResolutionFailure,
} from './user-resolution';

export { isSameOriginRequest } from './same-origin';
// The role check has no Next.js dependency so the custom server (Socket.IO) can use it: see ./roles.
export { hasRequiredRole } from './roles';
// Token -> user resolution without a Next.js dependency (the Socket.IO handshake uses it too): see ./user-resolution.
export { resolveUserFromToken } from './user-resolution';
export type {
  AcceptedTokenKind,
  RequestUser,
  ResolveUserOptions,
  UserResolution,
  UserResolutionFailure,
} from './user-resolution';
// Revocation rule without a Next.js dependency (the Socket.IO handshake uses it too): see ./token-revocation.
export { isIssuedBeforeRevocation } from './token-revocation';

/**
 * Token extraction and user resolution for API routes.
 *
 * - Bearer header first (API clients), then the dashboard's `access_token` cookie.
 * - CSRF (CWE-352): a cookie only authenticates a state-changing request (anything but GET / HEAD / OPTIONS) when it
 *   comes from this origin. The cookie is SameSite=lax, which still sends it from another port on the same host
 *   or a sibling subdomain (same site, different origin). Bearer requests are not affected: browsers never attach
 *   the header on their own.
 * - No development fallback: a request without a valid token is unauthenticated in every environment.
 */
export type AccessTokenResult =
  | { ok: true; token: string; source: 'bearer' | 'cookie' }
  | {
      ok: false;
      token: null;
      reason: 'missing' | 'invalid-token' | 'cross-origin-cookie';
    };

/** The access cookie of a NextRequest, or of a plain Request (parsed from the Cookie header). */
function readAccessTokenCookie(
  request: Request | NextRequest
): string | undefined {
  const parsed = (request as NextRequest).cookies;
  if (parsed) return readSessionCookie(parsed, 'access_token');
  return readSessionCookieFromHeader(
    request.headers.get('cookie'),
    'access_token'
  );
}

export function extractAccessToken(
  request: Request | NextRequest
): AccessTokenResult {
  const authorization = request.headers.get('authorization') ?? '';
  // Header values are trimmed in transit (and by Headers), so an empty `Bearer ` arrives as exactly `Bearer`
  if (authorization === 'Bearer' || authorization.startsWith('Bearer ')) {
    const token = authorization.slice('Bearer'.length).trim();
    // `Authorization: Bearer ` with nothing after it is an attempt to authenticate that carries no token, not an
    // absent credential: 'missing' would let the opt-in development bypass apply, and would fall through to nothing
    return token
      ? { ok: true, token, source: 'bearer' }
      : { ok: false, token: null, reason: 'invalid-token' };
  }
  const cookie = readAccessTokenCookie(request);
  if (!cookie) {
    return { ok: false, token: null, reason: 'missing' };
  }
  if (
    !SAFE_METHODS.has(request.method.toUpperCase()) &&
    !isSameOriginRequest(request)
  ) {
    return { ok: false, token: null, reason: 'cross-origin-cookie' };
  }
  return { ok: true, token: cookie, source: 'cookie' };
}

/**
 * Resolve the user of a request: Bearer header, else the `access_token` cookie (for a state-changing request only
 * from this origin, see the top of this file). Without a request, the cookie of the current Next.js request
 * (`cookies()`), which is what server components and the argument-less verifyAuth() have.
 */
export async function resolveRequestUser(
  request?: Request | NextRequest
): Promise<UserResolution> {
  if (!request) {
    const token = readSessionCookie(await cookies(), 'access_token');
    return token
      ? resolveUserFromToken(token)
      : { ok: false, reason: 'missing' };
  }
  // A route may resolve the user more than once for the same request (a guard, then the handler): one lookup per
  // Request object. No TTL cache: a lock or a deletion takes effect on the next request. A failed lookup is not kept.
  const known = resolutions.get(request);
  if (known) return known;
  const extracted = extractAccessToken(request);
  const pending: Promise<UserResolution> =
    extracted.ok === false
      ? Promise.resolve({ ok: false, reason: extracted.reason })
      : resolveUserFromToken(extracted.token);
  resolutions.set(request, pending);
  const resolution = await pending;
  if (resolution.ok === false && resolution.reason === 'unavailable')
    resolutions.delete(request);
  return resolution;
}

const resolutions = new WeakMap<Request, Promise<UserResolution>>();

/** Status of the response for a failed resolution: 403 cross-origin cookie, 503 lookup failed, else 401. */
export function resolutionFailureStatus(
  reason: UserResolutionFailure
): 401 | 403 | 503 {
  if (reason === 'cross-origin-cookie') return 403;
  return reason === 'unavailable' ? 503 : 401;
}

/**
 * Error of the throwing wrappers (verifyAuth / verifyAuthWithBearer). The message stays 'Unauthorized' for every
 * status, because routes map it to their 401 response; `status` carries 403 / 503 for the routes that use it.
 */
export class AuthError extends Error {
  readonly status: 401 | 403 | 503;
  constructor(status: 401 | 403 | 503) {
    super('Unauthorized');
    this.name = 'AuthError';
    this.status = status;
  }
}

/** Status of an error thrown by a wrapper: its `status` for an AuthError, 401 for any other auth failure. */
export function authErrorStatus(error: unknown): 401 | 403 | 503 {
  return error instanceof AuthError ? error.status : 401;
}

/** The response for an authentication failure: 403 Forbidden, 503 Service temporarily unavailable, else 401. */
export function authFailureResponse(status: 401 | 403 | 503): NextResponse {
  const error =
    status === 403
      ? 'Forbidden'
      : status === 503
        ? 'Service temporarily unavailable'
        : 'Unauthorized';
  return NextResponse.json({ error }, { status });
}

/**
 * For the catch block of a route that calls a throwing wrapper (verifyAuth / verifyAuthWithBearer): the response to
 * send when `error` is an AuthError (its own 401 / 403 / 503), or null for any other error. Without it a route that
 * maps every auth failure to 401 turns a cross-origin cookie (403) and a failed user lookup (503) into 401.
 */
export function authErrorResponse(error: unknown): NextResponse | null {
  return error instanceof AuthError ? authFailureResponse(error.status) : null;
}

/**
 * Authenticate and authorize. Returns the user, or the response to send:
 * 403 for a cookie on a cross-origin state-changing request, 401 without a valid session, 403 for a missing role.
 * `roles: ['ADMIN']` also admits SUPER_ADMIN.
 */
export async function requireRequestUser(
  request: NextRequest,
  options: { roles?: string[] } = {}
): Promise<
  | { user: RequestUser; response?: undefined }
  | { user?: undefined; response: NextResponse }
> {
  const resolution = await resolveRequestUser(request);
  if (resolution.ok === false) {
    return {
      response: authFailureResponse(resolutionFailureStatus(resolution.reason)),
    };
  }
  const user = resolution.user;
  if (options.roles && !hasRequiredRole(user.role, options.roles)) {
    return { response: authFailureResponse(403) };
  }
  return { user };
}

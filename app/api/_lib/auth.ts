import { cookies } from 'next/headers';
import { accessTokenExpiresIn, signJwt } from './auth/jwt-keys';
import {
  expiredSessionCookies,
  sessionCookieWrites,
} from './auth/session-cookie';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  REFRESH_TOKEN_AUDIENCE,
  WEBSOCKET_TOKEN_AUDIENCE,
  verifyAccessTokenClaims,
  verifyRefreshSessionClaims,
  type RefreshSessionClaims,
} from './auth/token-claims';
import { createSession, type SessionHandle } from './auth/session-store';
import { canSignRefreshToken } from './auth/refresh-decision';
import { DEV_BYPASS_USER, isDevAuthBypassEnabled } from './auth/dev-bypass';
import {
  AuthError,
  hasRequiredRole,
  resolutionFailureStatus,
  resolveRequestUser,
} from './auth/request-auth';

type JwtPayload = {
  sub: string;
  email: string;
  role?: string;
};

// Access tokens carry iss / aud (auth/token-claims.ts) so that every verifier accepts them, and every verifier
// requires them, so refresh / websocket tokens signed with the same key are not accepted as access tokens.
// Signed with RS256 when an RSA key is configured, else HS256 with JWT_SECRET (auth/jwt-keys.ts).
export function signAccessToken(payload: JwtPayload, now?: Date) {
  // `now` (a refresh passes the time it signs: after the user check, after the wait when it waited) fixes iat; exp is
  // iat + JWT_EXPIRES_IN either way
  return signJwt(
    now ? { ...payload, iat: Math.floor(now.getTime() / 1000) } : payload,
    {
      expiresIn: accessTokenExpiresIn(),
      issuer: ACCESS_TOKEN_ISSUER,
      audience: ACCESS_TOKEN_AUDIENCE,
      hmacSecret: process.env['JWT_SECRET'],
    }
  );
}

/**
 * The HS256 secret of refresh tokens: JWT_REFRESH_SECRET, else JWT_SECRET. Under RS256 new refresh tokens are signed
 * with the RSA key, but HS256 refresh tokens verify with this secret until both variables are removed.
 */
function refreshHmacSecret(): string | undefined {
  return process.env['JWT_REFRESH_SECRET'] || process.env['JWT_SECRET'];
}

export function verifyAccessToken(token: string): JwtPayload | null {
  return verifyAccessTokenClaims(token);
}

/**
 * Sign the refresh token of a session: only `sub`, `sid` (Session.id) and `jti` (the generation) next to `type` /
 * `aud` (no e-mail, no role: the access token is rebuilt from the database at refresh), with `exp` = the session's
 * absolute expiry (a rotation does not extend it) and `iat` set from `now`.
 */
export function signRefreshToken(
  payload: JwtPayload,
  session: SessionHandle,
  now: Date = new Date()
) {
  // iat is fixed here so that iat + expiresIn (whole seconds, rounded down) can never pass the session's expiresAt
  const iat = Math.floor(now.getTime() / 1000);
  if (!canSignRefreshToken(session.expiresAt, now))
    throw new Error('session already expired');
  const seconds = Math.floor((session.expiresAt.getTime() - iat * 1000) / 1000);
  return signJwt(
    {
      sub: payload.sub,
      sid: session.id,
      jti: session.jti,
      type: 'refresh',
      iat,
    },
    {
      expiresIn: seconds,
      issuer: ACCESS_TOKEN_ISSUER,
      audience: REFRESH_TOKEN_AUDIENCE,
      hmacSecret: refreshHmacSecret(),
    }
  );
}

/** Claims of a session refresh token (it has `sid` and `jti`), or null. Signature and expiry only, no database. */
export function verifyRefreshSession(
  token: string
): RefreshSessionClaims | null {
  return verifyRefreshSessionClaims(token, refreshHmacSecret());
}

export interface AuthTokens {
  access: string;
  refresh: string;
}

/** Sign both tokens (no I/O): the refresh route does it before it rotates, so a signing failure cannot follow the rotation. */
export function issueAuthTokens(
  payload: JwtPayload,
  session: SessionHandle,
  now: Date = new Date()
): AuthTokens {
  return {
    access: signAccessToken(payload, now),
    refresh: signRefreshToken(payload, session, now),
  };
}

/**
 * Set the access and refresh cookies. The login route passes the row it created after reading the password hash again,
 * the refresh route the session it has just rotated (same `id`, new `jti`) and the tokens it signed beforehand. Without
 * `session` a new row is created with no such re-read; the production callers always pass one.
 */
export async function setAuthCookies(
  payload: JwtPayload,
  options: { session?: SessionHandle; now?: Date; tokens?: AuthTokens } = {}
): Promise<any> {
  const now = options.now ?? new Date();
  const tokens =
    options.tokens ??
    issueAuthTokens(
      payload,
      options.session ?? (await createSession(payload.sub, now)),
      now
    );
  const store = await cookies();
  for (const { name, value, options: cookieOptions } of sessionCookieWrites({
    access_token: tokens.access,
    refresh_token: tokens.refresh,
  })) {
    store?.set(name, value, cookieOptions);
  }
}

// Generate a WebSocket-specific token with shorter expiry
export function signWebSocketToken(
  payload: JwtPayload,
  options: {
    expiresIn?: string | number;
    claims?: { purpose?: string };
    /** Issued-at in seconds, to carry over the `iat` of the access token this one was requested with. */
    iat?: number;
  } = {}
) {
  return signJwt(
    {
      ...options.claims,
      ...payload,
      ...(options.iat !== undefined ? { iat: options.iat } : {}),
      type: 'websocket',
    },
    {
      expiresIn: options.expiresIn ?? '15m', // Short-lived for WebSocket connections
      issuer: ACCESS_TOKEN_ISSUER,
      audience: WEBSOCKET_TOKEN_AUDIENCE,
      hmacSecret: process.env['JWT_SECRET'],
    }
  );
}

export async function clearAuthCookies(): Promise<any> {
  const store = await cookies();
  // Both the `__Host-` and the legacy names, with the attributes they were set with
  for (const { name, value, options } of expiredSessionCookies()) {
    store?.set(name, value, options);
  }
}

// Standardized auth user type for consistent API usage
export type AuthUser = {
  id: string; // User's database ID (for backward compatibility)
  sub: string; // Same as id (JWT standard claim)
  email: string;
  role?: string | undefined; // Explicitly allow undefined for exactOptionalPropertyTypes
};

/**
 * Wrappers of resolveRequestUser (request-auth.ts), the one place that resolves a user: token -> claims -> user in
 * the database (not deleted, not locked) -> database role. They throw 'Unauthorized' (callers map it to 401).
 * The only exception is the opt-in development bypass (isDevAuthBypassEnabled), and only when there is no token.
 */
async function authenticate(request?: Request): Promise<AuthUser> {
  const resolution = await resolveRequestUser(request);
  if (resolution.ok) {
    const { id, email, role } = resolution.user;
    return { id, sub: id, email, role };
  }
  if (resolution.reason === 'missing' && isDevAuthBypassEnabled()) {
    const { id, email, role } = DEV_BYPASS_USER;
    return { id, sub: id, email, role };
  }
  throw new AuthError(resolutionFailureStatus(resolution.reason));
}

function assertRole(user: AuthUser, requiredRoles?: string[]): AuthUser {
  if (requiredRoles && !hasRequiredRole(user.role, requiredRoles)) {
    throw new AuthError(403); // authenticated, but the role is not enough
  }
  return user;
}

// Function overloads for verifyAuth to resolve compilation conflicts
export async function verifyAuth(): Promise<AuthUser>;
export async function verifyAuth(requiredRoles: string[]): Promise<AuthUser>;
export async function verifyAuth(requiredRoles?: string[]): Promise<AuthUser> {
  return assertRole(await authenticate(), requiredRoles);
}

// Function overloads for verifyAuthWithBearer
export async function verifyAuthWithBearer(): Promise<AuthUser>;
export async function verifyAuthWithBearer(request: Request): Promise<AuthUser>;
export async function verifyAuthWithBearer(
  request?: Request
): Promise<AuthUser> {
  return authenticate(request);
}

import { verifyJwt } from './jwt-keys';
import { isIssuedInTheFuture } from './token-revocation';

/**
 * Access-token claims shared by the signer (signAccessToken) and every verifier (verifyAccessToken,
 * verifyAuth). They used to disagree: the signer set no iss / aud while two verifiers required
 * them (logged-in users got 401), and two other verifiers checked neither, so refresh and websocket tokens — signed
 * with the same secret — were accepted as access tokens.
 */
export const ACCESS_TOKEN_ISSUER = process.env['JWT_ISSUER'] || 'ceviora';
export const ACCESS_TOKEN_AUDIENCE =
  process.env['JWT_AUDIENCE'] || 'ceviora-users';
/**
 * Accepted signature algorithms: RS256 with a known `kid` (jwt-keys.ts), and HS256 with JWT_SECRET while it is set
 * (the migration from HS256; docs/adr/0022-jwt-rs256-signing.md). Each is verified only with its own kind of key.
 */
export const ACCESS_TOKEN_ALGORITHMS: ['RS256', 'HS256'] = ['RS256', 'HS256'];

/** Audiences of the other two token kinds. They differ from the access audience, so a token of one kind never verifies as another. */
export const WEBSOCKET_TOKEN_AUDIENCE = 'ceviora-websocket';
export const REFRESH_TOKEN_AUDIENCE = 'ceviora-refresh';

const NON_ACCESS_TOKEN_TYPES = new Set(['refresh', 'websocket']);

/** False for payloads that declare another token type (refresh / websocket). */
export function isAccessTokenPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const type = (payload as { type?: unknown }).type;
  return !(typeof type === 'string' && NON_ACCESS_TOKEN_TYPES.has(type));
}

export interface AccessTokenClaims {
  sub: string;
  email: string;
  role?: string;
  /** Issued-at, seconds since the epoch (jsonwebtoken sets it on every token signAccessToken signs). */
  iat?: number;
  /** Expiry, seconds since the epoch (verifyAccessTokenClaims requires it to be a number). */
  exp?: number;
}

/**
 * Verify an access token: RS256 with a known key, or HS256 with JWT_SECRET (jwt-keys.ts); issuer / audience of
 * Ceviora; not a refresh / websocket token. Null for anything else (there is no built-in fallback key).
 */
export function verifyAccessTokenClaims(
  token: string
): AccessTokenClaims | null {
  try {
    const payload = verifyJwt(token, {
      issuer: ACCESS_TOKEN_ISSUER,
      audience: ACCESS_TOKEN_AUDIENCE,
      hmacSecret: process.env['JWT_SECRET'],
    });
    if (!isAccessTokenPayload(payload)) return null;
    // exp is required: a token that never expires is not one this server issued (signAccessToken sets expiresIn)
    if (typeof (payload as { exp?: unknown }).exp !== 'number') return null;
    // an iat in the future was not signed by this server (and would outlive any later revocation)
    if (isIssuedInTheFuture((payload as { iat?: unknown }).iat)) return null;
    const sub = (payload as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub
      ? (payload as unknown as AccessTokenClaims)
      : null;
  } catch {
    return null;
  }
}

/**
 * Verify a token of a typed kind (websocket / refresh): RS256 or HS256 as for access tokens, issuer of Ceviora, the audience of that kind, `type`
 * claim equal to the kind (required, not optional), `exp` required, `iat` not in the future. Null for anything else.
 */
function verifyTypedTokenClaims(
  token: string,
  secret: string | undefined,
  kind: 'websocket' | 'refresh',
  audience: string
): AccessTokenClaims | null {
  try {
    const payload = verifyJwt(token, {
      issuer: ACCESS_TOKEN_ISSUER,
      audience,
      hmacSecret: secret,
    });
    if (!payload || typeof payload !== 'object') return null;
    if ((payload as { type?: unknown }).type !== kind) return null;
    if (typeof (payload as { exp?: unknown }).exp !== 'number') return null;
    if (isIssuedInTheFuture((payload as { iat?: unknown }).iat)) return null;
    const sub = (payload as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub
      ? (payload as unknown as AccessTokenClaims)
      : null;
  } catch {
    return null;
  }
}

/** Claims of a WebSocket token (signWebSocketToken / POST /api/auth/websocket-token): `type: 'websocket'` and the websocket audience. */
export function verifyWebSocketTokenClaims(
  token: string
): AccessTokenClaims | null {
  return verifyTypedTokenClaims(
    token,
    process.env['JWT_SECRET'],
    'websocket',
    WEBSOCKET_TOKEN_AUDIENCE
  );
}

/** Claims of a refresh token: `type: 'refresh'` is required, with the refresh audience. `secret` is the HS256 refresh secret (RS256 refresh tokens use the RSA keys). */
export function verifyRefreshTokenClaims(
  token: string,
  secret: string | undefined
): AccessTokenClaims | null {
  return verifyTypedTokenClaims(
    token,
    secret,
    'refresh',
    REFRESH_TOKEN_AUDIENCE
  );
}

/** What a session refresh token says (ADR-0027): whose session (`sub`, `sid`), which generation (`jti`), when. */
export interface RefreshSessionClaims {
  sub: string;
  /** `Session.id` */
  sid: string;
  /** The generation of the token: equal to `Session.token` while it is the current one. */
  jti: string;
  iat: number;
  exp: number;
}

/**
 * Claims of a session refresh token: everything verifyRefreshTokenClaims checks, plus a string `sid` and `jti` and a
 * numeric `iat`. A token of the older shape (no `sid` / `jti`) is null: it has no session row to rotate.
 */
export function verifyRefreshSessionClaims(
  token: string,
  secret: string | undefined
): RefreshSessionClaims | null {
  const claims = verifyRefreshTokenClaims(token, secret) as
    | (AccessTokenClaims & { sid?: unknown; jti?: unknown; exp?: unknown })
    | null;
  if (!claims) return null;
  const { sub, sid, jti, iat, exp } = claims;
  if (
    typeof sid !== 'string' ||
    !sid ||
    typeof jti !== 'string' ||
    !jti ||
    typeof iat !== 'number' ||
    typeof exp !== 'number'
  )
    return null;
  return { sub, sid, jti, iat, exp };
}

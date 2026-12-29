import { prisma } from '@/app/lib/prisma';
import { authLogger } from '@/app/lib/monitoring/logger';
import {
  verifyAccessTokenClaims,
  verifyWebSocketTokenClaims,
  type AccessTokenClaims,
} from './token-claims';
import { isIssuedBeforeRevocation } from './token-revocation';
import { lockRefusesSessions } from './login-lock';

/**
 * Token -> user resolution with no Next.js dependency (no `next/headers`), so the custom server (Socket.IO handshake,
 * bundled by scripts/build-server.mjs, which refuses `next/headers`) and the HTTP routes share one implementation.
 * request-auth.ts re-exports everything here; the request-level parts (Bearer / cookie extraction, CSRF) stay there.
 */

export interface RequestUser {
  id: string;
  email: string;
  role: string;
  name: string | null;
}

export type UserResolutionFailure =
  | 'missing'
  | 'cross-origin-cookie'
  | 'invalid-token'
  | 'token-revoked' // issued before the user's passwordChangedAt or tokensValidAfter (a password change or a session sign-out revokes every earlier access token)
  | 'user-not-found' // unknown or soft-deleted
  | 'user-locked'
  | 'unavailable'; // the user lookup failed (database down): not an answer about the user, fail closed with 503

export type UserResolution =
  | { ok: true; user: RequestUser }
  | { ok: false; reason: UserResolutionFailure };

/** Token kinds resolveUserFromToken may accept. HTTP routes accept only `access`; the Socket.IO handshake also `websocket`. */
export type AcceptedTokenKind = 'access' | 'websocket';

export interface ResolveUserOptions {
  accept?: readonly AcceptedTokenKind[];
}

function verifyClaims(
  token: string,
  accept: readonly AcceptedTokenKind[]
): AccessTokenClaims | null {
  if (accept.includes('access')) {
    const claims = verifyAccessTokenClaims(token);
    if (claims) return claims;
  }
  if (accept.includes('websocket')) return verifyWebSocketTokenClaims(token);
  return null;
}

/**
 * The one place that turns a token into a user: claims (RS256 or HS256 per jwt-keys.ts, iss / aud, not a refresh / websocket token unless the
 * caller accepts websocket tokens) -> the user in the database (not deleted, not locked by an operator, not revoked) -> the database
 * role. Every other entry point (verifyAuth, verifyAuthWithBearer, withRBAC, requireRequestUser, the
 * Socket.IO handshake, ...) is a wrapper of this. There is no development shortcut here; the opt-in bypass lives in the
 * wrappers (dev-bypass.ts).
 */
export async function resolveUserFromToken(
  token: string,
  options: ResolveUserOptions = {}
): Promise<UserResolution> {
  const claims = verifyClaims(token, options.accept ?? ['access']);
  const id = claims?.sub;
  if (!claims || !id) return { ok: false, reason: 'invalid-token' };
  const found = await lookupUser(id, claims.iat);
  // a session sign-out (DELETE /api/user/sessions[/id]) ends every access token issued up to that second; same rule
  // as passwordChangedAt (lookupUser). Not applied to resolveUserById: a refresh token of a live session must keep working.
  if (
    found.resolution.ok &&
    isIssuedBeforeRevocation(claims.iat, found.tokensValidAfter)
  )
    return { ok: false, reason: 'token-revoked' };
  return found.resolution;
}

/**
 * The user-side half of resolveUserFromToken, for a caller that has verified a token of its own kind (the session
 * refresh): the user in the database (not deleted, not locked), and not revoked by a password change after `iat`.
 * `tokensValidAfter` is not applied here: it ends issued access tokens only, and the refresh token of a session that
 * is still alive must keep working after another session was signed out. A caller that issues an access token uses
 * resolveUserWithCutoff and clockAfterRevocation instead.
 */
export async function resolveUserById(
  id: string,
  iat: unknown
): Promise<UserResolution> {
  return (await lookupUser(id, iat)).resolution;
}

/**
 * resolveUserById plus the user's `tokensValidAfter` (null when none), for the refresh route: an access token it signs
 * in the same second as the cut-off would be rejected, so it waits for the next second first.
 */
export async function resolveUserWithCutoff(
  id: string,
  iat: unknown
): Promise<{ resolution: UserResolution; tokensValidAfter: Date | null }> {
  return lookupUser(id, iat);
}

async function lookupUser(
  id: string,
  iat: unknown
): Promise<{ resolution: UserResolution; tokensValidAfter: Date | null }> {
  const refused = (reason: UserResolutionFailure) => ({
    resolution: { ok: false, reason } as UserResolution,
    tokensValidAfter: null,
  });
  let user;
  try {
    user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        role: true,
        name: true,
        deletedAt: true,
        lockedUntil: true,
        failedLoginAttempts: true,
        passwordChangedAt: true,
        tokensValidAfter: true,
      },
    });
  } catch (error) {
    authLogger?.error(
      'User lookup failed during authentication',
      { userId: id },
      error as Error
    );
    return refused('unavailable');
  }
  if (!user || user.deletedAt) return refused('user-not-found');
  if (
    user.lockedUntil &&
    lockRefusesSessions(user.lockedUntil, user.failedLoginAttempts, new Date())
  )
    return refused('user-locked');
  if (isIssuedBeforeRevocation(iat, user.passwordChangedAt))
    return refused('token-revoked');
  return {
    resolution: {
      ok: true,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        name: user.name ?? null,
      },
    },
    tokensValidAfter: user.tokensValidAfter,
  };
}

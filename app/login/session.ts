import { verifyRefreshSession } from '@/app/api/_lib/auth';
import {
  resolveUserFromToken,
  type UserResolution,
} from '@/app/api/_lib/auth/user-resolution';

/**
 * Whether the access token cookie belongs to a user who may use the dashboard right now. The same check as the API
 * (signature and claims, then the user in the database: not deleted, not locked, not revoked by a password change), so
 * /login never sends a user to /dashboard whose API calls would all be 401 (SEC-1).
 */
export async function isSignedIn(
  token: string | undefined,
  resolve: (token: string) => Promise<UserResolution> = resolveUserFromToken
): Promise<boolean> {
  if (!token) return false;
  const result = await resolve(token);
  return result.ok;
}

/**
 * Whether the refresh cookie could still renew the session: it verifies (signature, audience, type, expiry, sid / jti;
 * no database), the same condition proxy.ts lets /dashboard through on. Without this, a user whose access token
 * expired would be stopped at /login although the dashboard would open for them.
 */
export function hasRefreshableSession(token: string | undefined): boolean {
  return !!token && !!verifyRefreshSession(token);
}

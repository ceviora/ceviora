import type { NextRequest } from 'next/server';
import { verifyRefreshSession } from '../auth';
import { readSessionCookie } from './session-cookie';

/**
 * The `Session.id` of the browser session this request belongs to: the `sid` of its refresh cookie (the access token
 * does not carry one), and only when the token is for `userId`. Signature and expiry are checked, the row is not
 * (callers compare it with rows they already loaded). Null without a refresh cookie or with one that does not verify.
 */
export function currentSessionId(
  request: NextRequest,
  userId: string
): string | null {
  const token = readSessionCookie(request.cookies, 'refresh_token');
  const claims = token ? verifyRefreshSession(token) : null;
  return claims && claims.sub === userId ? claims.sid : null;
}

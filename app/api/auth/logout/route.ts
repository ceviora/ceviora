import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { clearAuthCookies, verifyRefreshSession } from '../../_lib/auth';
import { readSessionCookie } from '../../_lib/auth/session-cookie';
import { revokeSession } from '../../_lib/auth/session-store';
import { logger } from '@/app/lib/monitoring/logger';

/**
 * End the session on the server before the cookies go: the refresh cookie names the session row (`sid`), which is
 * revoked, so a copy of the refresh token stops working too. Works with an expired access token (it reads only the
 * refresh cookie) and with an invalid refresh token (nothing to revoke). A failure to revoke is logged and the cookies
 * are cleared anyway: the browser is signed out, and the row cannot be refreshed past its absolute expiry.
 */
async function revokeCurrentSession(): Promise<void> {
  try {
    const token = readSessionCookie(await cookies(), 'refresh_token');
    const claims = token ? verifyRefreshSession(token) : null;
    if (claims) await revokeSession(claims.sid, claims.sub);
  } catch (error) {
    logger.error('Logout: could not revoke the session', error);
  }
}

export async function POST() {
  try {
    await revokeCurrentSession();
    await clearAuthCookies();
    return NextResponse.json(
      { success: true, message: 'Logged out successfully' },
      { status: 200 }
    );
  } catch (error) {
    logger.error('Logout error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to logout' },
      { status: 500 }
    );
  }
}

// Redirect with a relative Location so the browser stays on the origin it used. An absolute URL was wrong both
// ways: a fixed http://localhost:33000, and request.nextUrl.origin, which the custom server builds from its own
// `hostname: 'localhost'` — LAN and deployed users were sent to their own machine. The path is fixed (no open redirect).
function redirectToLogin(): NextResponse {
  return new NextResponse(null, {
    status: 307,
    headers: { Location: '/login' },
  });
}

export async function GET(request: NextRequest) {
  // A GET is a link or an <img> on any site: only the browser's own navigation (same-origin, or `none` for a typed
  // URL or bookmark) signs out; anything else, or no Sec-Fetch-Site at all, is redirected without touching the cookies
  const site = request.headers.get('sec-fetch-site');
  if (site !== 'same-origin' && site !== 'none') {
    return redirectToLogin();
  }
  try {
    await revokeCurrentSession();
    await clearAuthCookies();
  } catch (error) {
    logger.error('Logout redirect error:', error);
  }
  return redirectToLogin();
}

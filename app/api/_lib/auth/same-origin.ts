import type { NextRequest } from 'next/server';
import { hasSessionCookie } from './session-cookie';
import { LOGIN_PATH, REFRESH_PATH, decodedPath } from './auth-paths';

export { LOGIN_PATH, REFRESH_PATH };

/**
 * CSRF (CWE-352) for the dashboard's cookie session. No heavy imports: proxy.ts uses this for every /api request.
 *
 * The session cookies are SameSite=lax, which still sends it from another port on the same host or a sibling
 * subdomain (same site, different origin). A cookie therefore only authenticates a state-changing request when the
 * browser marks it same-origin. Bearer requests are not affected: browsers never attach that header on their own.
 */
export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The app's canonical origin from the same variables the e-mail links use (`NEXT_PUBLIC_APP_URL`, else `APP_URL`);
 * null when unset or not a URL. Read per call so a test or a late-loaded env is honoured.
 */
function configuredOrigin(): string | null {
  const raw = process.env['NEXT_PUBLIC_APP_URL'] || process.env['APP_URL'];
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * True only when the browser marks the request as same-origin, or its Origin equals this server's origin: the
 * configured canonical origin (scheme, host and port) when there is one, else the Host header.
 */
export function isSameOriginRequest(request: Request | NextRequest): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite) {
    return fetchSite === 'same-origin';
  }
  const origin = request.headers.get('origin');
  if (!origin) {
    return false;
  }
  try {
    const canonical = configuredOrigin();
    if (canonical) {
      return new URL(origin).origin === canonical;
    }
    const ownHost =
      request.headers.get('host') ??
      (request as NextRequest).nextUrl?.host ??
      new URL(request.url).host;
    return new URL(origin).host === ownHost;
  } catch {
    return false;
  }
}

/**
 * True when the request would be authenticated by the session cookie for a state change that did not come from
 * this origin. Applies to every /api route (proxy.ts), whatever auth helper the route uses.
 */
export function isCrossOriginCookieWrite(request: NextRequest): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return false;
  if (!hasSessionCookie(request.cookies)) return false;
  // A Bearer header does not exempt a request that also carries the session cookie: some helpers
  // (verifyAuthWithBearer) fall back to the cookie when the Bearer token is invalid, so `Authorization: Bearer x`
  // plus the cookie would otherwise skip this check (SEC-1d). Same-origin requests still pass.
  return !isSameOriginRequest(request);
}

/**
 * URL paths of the routes that mint a session (call setAuthCookies). They have no cookie to check yet, so each is
 * guarded by the origin check below. tests/unit/security/route-auth-inventory.test.ts fails when a route that calls
 * setAuthCookies is not listed here.
 */
export const SESSION_MINTING_PATHS: readonly string[] = [
  LOGIN_PATH,
  REFRESH_PATH,
];

/**
 * Login CSRF: a POST to a session-minting route that did not come from this origin. There is no session cookie to
 * check yet, so isCrossOriginCookieWrite() lets it through; without this, another site could sign the victim's
 * browser in to the attacker's account (a form POST with `text/plain` is a "simple" request, and the route reads
 * the body as JSON whatever its Content-Type). Browsers always send Origin (or Sec-Fetch-Site) on a POST, so a
 * request with neither is not from a browser's cross-site form and is refused too (fail-closed, same rule as above).
 */
export function isCrossOriginSessionMint(request: NextRequest): boolean {
  if (request.method.toUpperCase() !== 'POST') return false;
  if (!SESSION_MINTING_PATHS.includes(decodedPath(request.nextUrl.pathname)))
    return false;
  return !isSameOriginRequest(request);
}

/** What a log line may say about a refused cross-origin request: no body, no cookie, only the host of Origin. */
export function describeCrossOrigin(request: NextRequest | Request) {
  let originHost: string | null = null;
  const origin = request.headers.get('origin');
  if (origin) {
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = 'invalid';
    }
  }
  let path: string;
  try {
    path = new URL(request.url).pathname;
  } catch {
    path = 'invalid';
  }
  return {
    path,
    method: request.method,
    secFetchSite: request.headers.get('sec-fetch-site'),
    originHost,
    host: request.headers.get('host'),
  };
}

/** True when the Content-Type is application/json (parameters such as charset are allowed). */
export function isJsonContentType(request: Request | NextRequest): boolean {
  const type = request.headers
    .get('content-type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  return type === 'application/json';
}

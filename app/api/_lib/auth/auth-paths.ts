/**
 * Paths of the session routes and the one way to compare a request path with them. No server imports, so the
 * browser bundle (session-fetch), proxy.ts, the rate limiters and the CSRF check all use the same constants and the
 * same decoding (a percent-encoded `/api/auth/%72efresh` reaches the route once Next decodes it).
 */

/** The login route: it creates the session cookie from credentials in the body. */
export const LOGIN_PATH = '/api/auth/login';

/** The refresh route: it replaces the session cookies from the refresh cookie (ADR-0027). */
export const REFRESH_PATH = '/api/auth/refresh';

export const LOGOUT_PATH = '/api/auth/logout';

/** The path as the route sees it: percent-escapes decoded (a malformed escape is kept as written), no trailing `/`. */
export function decodedPath(pathname: string): string {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // malformed escape: compare as written
  }
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

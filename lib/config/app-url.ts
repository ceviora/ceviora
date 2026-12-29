import { isDevelopmentLike } from '@/lib/security/tls-policy';

/**
 * The origin that links in mails and notifications point to. Read on every call (never cached at import), from
 * `NEXT_PUBLIC_APP_URL`, else `APP_URL`, and only through `validatedAppBaseUrl` (never used raw).
 */
const configured = (): string =>
  process.env['NEXT_PUBLIC_APP_URL'] || process.env['APP_URL'] || '';

/**
 * The configured origin when it is certainly an origin, or null. It parses as a URL, is https: (http: too only in
 * development and test, the project's fail-closed rule), and has no credentials, query, fragment, whitespace, control
 * character or backslash. Anything else (unset, `localhost:33000` without a scheme, `javascript:…`) is null. The result
 * is rebuilt from the parsed URL (origin and path), never the raw value, so a value that parsers read differently
 * cannot send a reader elsewhere.
 */
export function validatedAppBaseUrl(): string | null {
  const value = configured();
  if (/[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const allowed =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && isDevelopmentLike(process.env['NODE_ENV']));
  const plain =
    allowed &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    !/[?#@]/.test(value);
  return plain ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : null;
}

/**
 * The origin for an invitation link, or null. An invitation link carries a bearer token, so it is built only from a
 * value that `validatedAppBaseUrl` accepts; otherwise nothing is sent. Kept as a name of its own because its callers
 * (team invitations) and their tests say "invitation"; it is not a second check.
 */
export function invitationBaseUrl(): string | null {
  return validatedAppBaseUrl();
}

/**
 * The origin Socket.IO accepts cross-origin requests from: the origin of `validatedAppBaseUrl()` (the same resolution as
 * the links in mails), else the local address of this server. Only the origin: a path in `APP_URL` is no part of a CORS
 * origin.
 */
export function socketCorsOrigin(port: number): string {
  const base = validatedAppBaseUrl();
  return base ? new URL(base).origin : `http://localhost:${port}`;
}

/**
 * One line for the log when a production start lacks a setting the product needs, or null. It does not refuse the start
 * (a missing link must not take the whole service down); it lists only the names, never a value.
 */
export function productionSettingsProblem(
  role: 'web' | 'worker'
): string | null {
  if (process.env['NODE_ENV'] !== 'production') return null;
  const missing: string[] = [];
  if (validatedAppBaseUrl() === null)
    missing.push('APP_URL (links in mails and notifications are left out)');
  if (!process.env['SMTP_HOST']) missing.push('SMTP_HOST (no mail is sent)');
  // Only the web process applies the limiter (the invitation route, the management API's write limit and the GitHub webhook limit)
  if (role === 'web' && process.env['UNIFIED_RATE_LIMITING'] !== 'true')
    missing.push(
      'UNIFIED_RATE_LIMITING (the invitation limit, the management API write limit and the GitHub webhook limit are off)'
    );
  return missing.length === 0
    ? null
    : `Production settings missing or unusable: ${missing.join(', ')}`;
}

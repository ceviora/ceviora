/**
 * The session cookies (`access_token`, `refresh_token`): their names, attributes and the one reader. Every place that
 * sets, reads or clears them goes through here (no Next.js dependency, so proxy.ts and tests can import it).
 *
 * In production (https) the names carry the `__Host-` prefix: the browser then accepts the cookie only with Secure,
 * Path=/ and no Domain, so a sibling subdomain cannot plant a `Domain=<parent>` cookie of that name to sign a victim
 * in as the attacker (TPA-5). Outside production (plain http) the prefix is not allowed by browsers, so the plain
 * names are used.
 *
 * Each environment reads only the name it writes (production: `__Host-` only; otherwise: the plain name only). A
 * production server that also read the plain name would let a sibling subdomain inject a session through it, and a
 * `__Host-` cookie left on localhost by a production build must not shadow the plain one in development.
 */
export type SessionCookieKind = 'access_token' | 'refresh_token';

export const SESSION_COOKIE_KINDS: readonly SessionCookieKind[] = [
  'access_token',
  'refresh_token',
];

const HOST_PREFIX = '__Host-';

export const isProduction = (env: NodeJS.ProcessEnv = process.env) =>
  env['NODE_ENV'] === 'production';

/** `__Host-<name>` in production (https), `<name>` elsewhere: browsers refuse the prefix without Secure. */
export function hostPrefixedName(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return isProduction(env) ? `${HOST_PREFIX}${name}` : name;
}

/** The name this environment writes. */
export function sessionCookieName(
  kind: SessionCookieKind,
  env: NodeJS.ProcessEnv = process.env
): string {
  return hostPrefixedName(kind, env);
}

export type SessionCookieOptions = {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: '/';
  maxAge?: number;
};

export function sessionCookieOptions(
  env: NodeJS.ProcessEnv = process.env
): SessionCookieOptions {
  return {
    httpOnly: true,
    secure: isProduction(env),
    sameSite: 'lax',
    path: '/',
  };
}

export type SessionCookieWrite = {
  name: string;
  value: string;
  options: SessionCookieOptions;
};

/** Cookies to send at login: the current name, plus (production) an expiry of the legacy name so they never disagree. */
export function sessionCookieWrites(
  tokens: Record<SessionCookieKind, string>,
  env: NodeJS.ProcessEnv = process.env
): SessionCookieWrite[] {
  const options = sessionCookieOptions(env);
  const writes: SessionCookieWrite[] = [];
  for (const kind of SESSION_COOKIE_KINDS) {
    writes.push({
      name: sessionCookieName(kind, env),
      value: tokens[kind],
      options,
    });
    if (isProduction(env)) {
      writes.push({
        name: kind,
        value: '',
        options: { ...options, maxAge: 0 },
      });
    }
  }
  return writes;
}

/**
 * Expiry of both the `__Host-` and the legacy name of each session cookie (logout, password change). Always both,
 * whatever the environment: an old name must not survive a sign-out.
 */
export function expiredSessionCookies(
  env: NodeJS.ProcessEnv = process.env
): SessionCookieWrite[] {
  const base = sessionCookieOptions(env);
  const writes: SessionCookieWrite[] = [];
  for (const kind of SESSION_COOKIE_KINDS) {
    // `__Host-` requires Secure (and Path=/, no Domain) on the Set-Cookie that expires it too
    writes.push({
      name: `${HOST_PREFIX}${kind}`,
      value: '',
      options: { ...base, secure: true, maxAge: 0 },
    });
    writes.push({ name: kind, value: '', options: { ...base, maxAge: 0 } });
  }
  return writes;
}

/** A cookie jar: `NextRequest.cookies`, the store of `cookies()` or any `{ get }`. */
export type CookieReader = {
  get(name: string): { value: string } | undefined;
};

/** The value of a session cookie under the name this environment writes only. Empty counts as absent. */
export function readSessionCookie(
  jar: CookieReader | undefined,
  kind: SessionCookieKind,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return jar?.get(sessionCookieName(kind, env))?.value || undefined;
}

/** Same as readSessionCookie for a raw `Cookie` header (a plain Request). */
export function readSessionCookieFromHeader(
  header: string | null | undefined,
  kind: SessionCookieKind,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const values = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    // Only SP and HTAB around the name (RFC 6265 OWS). String#trim also drops Unicode spaces such as U+00A0, which
    // would fold a planted `\u00A0__Host-…` cookie (no prefix check in the browser) into the `__Host-` name.
    const name = part.slice(0, eq).replace(/^[ \t]+|[ \t]+$/g, '');
    if (!values.has(name)) values.set(name, part.slice(eq + 1).trim());
  }
  return readSessionCookie(
    {
      get: name => {
        const value = values.get(name);
        return value === undefined ? undefined : { value };
      },
    },
    kind,
    env
  );
}

/**
 * Whether the request carries a session access cookie under either name. Deliberately wider than the reader: the CSRF
 * check applies to a cross-origin write whichever name is present (a cookie of the other name authenticates nothing
 * here, but refusing it costs nothing).
 */
export function hasAccessCookie(jar: CookieReader | undefined): boolean {
  return (
    !!jar?.get(`${HOST_PREFIX}access_token`)?.value ||
    !!jar?.get('access_token')?.value
  );
}

/**
 * Whether the request carries any session cookie (access or refresh) under either name. The CSRF check applies to a
 * cross-origin write whenever one is present: a refresh cookie alone authenticates the refresh and logout routes.
 */
export function hasSessionCookie(jar: CookieReader | undefined): boolean {
  return (
    hasAccessCookie(jar) ||
    !!jar?.get(`${HOST_PREFIX}refresh_token`)?.value ||
    !!jar?.get('refresh_token')?.value
  );
}

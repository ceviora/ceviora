/**
 * The line a script prints about the database it acts on: `host:port/database`, never the user or the password. Shared
 * by the scripts that print one (scripts/lib/cleanup-runner.ts, scripts/lib/operator.ts); it stays while operator.ts
 * (user-create, user-role: permanent commands) uses it.
 */

/**
 * Whether `shown` (the host and path the URL parser found) is exactly what stands after the last `@` of the string (or
 * after `://` when there is no `@`), up to the end or a `?`. A reader of a connection string and the URL parser can
 * disagree about where the host is (a password with a `/`, `?` or `#` in it); when they do, this is false.
 */
function authorityMatches(
  url: string,
  protocol: string,
  shown: string
): boolean {
  const prefix = `${protocol}//`;
  // the scheme is case-insensitive (the parser lowercases it); leading white space is not part of a URL
  if (url.slice(0, prefix.length).toLowerCase() !== prefix) return false;
  const afterScheme = url.slice(prefix.length);
  const tail = afterScheme.slice(afterScheme.lastIndexOf('@') + 1);
  if (!tail.startsWith(shown)) return false;
  const next = tail.charAt(shown.length);
  return next === '' || next === '?';
}

/** A `host` / `port` query parameter overrides the authority, and a fragment has no place in a connection string. */
const overridesAuthority = (u: URL): boolean =>
  !!u.hash || u.searchParams.has('host') || u.searchParams.has('port');

/** No host, no database, or a path that is not a plain `/database` (a `/` or `@` in it means the split went wrong). */
const oddHostOrPath = (u: URL): boolean =>
  !u.hostname || !/^\/[^/@]+$/.test(u.pathname);

/**
 * `host:port/database` of a connection string, never the user or the password; null (printed as unknown) unless the
 * parser and the string agree (`authorityMatches`). Also null for the shapes above, and for an `@` with no user parsed
 * (kept from an earlier version: the part before the `@` was taken for the host).
 */
export function describeTarget(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (overridesAuthority(u) || oddHostOrPath(u)) return null;
    if (url.includes('@') && !u.username && !u.password) return null;
    const shown = `${u.host}${u.pathname}`;
    return authorityMatches(url, u.protocol, shown) ? shown : null;
  } catch {
    return null;
  }
}

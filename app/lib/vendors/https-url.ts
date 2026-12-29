/**
 * The check that runs just before an external URL becomes a link (ADR-0024). No imports on purpose: client components
 * use it, and the server-side schemas (`schemas.ts`) pull in server-only modules.
 */

const MAX_URL_LENGTH = 2048;

/** The URL when it is https, has no userinfo and fits the column; null otherwise. */
export function safeHttpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url;
}

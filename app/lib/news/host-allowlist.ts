/**
 * The one rule for a news feed URL, with no imports so the server (checkNewsFeedUrl) and the registration form apply
 * exactly the same one. The server is the authority; the form only shows the reason early.
 *
 * `newsFeedUrlProblem` returns the first problem as a closed code, or null: not a URL (`invalid-url`), not https
 * (`scheme`), userinfo (`credentials`), a port other than 443 (`port`), or a host that the allowlist does not allow
 * (`host-not-allowed`; a trailing dot is another spelling of the name and is refused too).
 *
 * The allowlist is the news feeds' own list (the general SSRF allowlist also holds github.com, package registries and
 * nvd, which are not news sources). Changing it is a code change with an audit, on purpose: a SUPER_ADMIN cannot open a
 * new host from the screen (ADR-0024; DNS rebinding is pinned by safeOutboundFetch). A host in the list is one the crawler
 * may reach, not one whose terms allow automated fetching: whoever registers a feed checks its terms. An entry is either
 * - a domain (`cisa.gov`): that host and its subdomains, or
 * - a host and a path (`feeds.feedburner.com/TheHackersNews`): that host exactly, and that path or below. feedburner
 *   serves many publishers' feeds, so only the one feed we have checked is listed, not the host.
 */
export const NEWS_FEED_ALLOWLIST: readonly string[] = [
  'cisa.gov',
  'schneier.com',
  'krebsonsecurity.com',
  'thehackernews.com',
  'securityweek.com',
  'bleepingcomputer.com',
  'darkreading.com',
  'feeds.feedburner.com/TheHackersNews',
];

export type NewsFeedUrlProblem =
  'invalid-url' | 'scheme' | 'credentials' | 'port' | 'host-not-allowed';

function allowedByEntry(url: URL, entry: string): boolean {
  const host = url.hostname.toLowerCase();
  const slash = entry.indexOf('/');
  if (slash < 0) return host === entry || host.endsWith(`.${entry}`);
  const entryPath = `/${entry.slice(slash + 1)}`;
  return (
    host === entry.slice(0, slash) &&
    (url.pathname === entryPath || url.pathname.startsWith(`${entryPath}/`))
  );
}

/** The first problem of a news feed URL, or null when it is acceptable (before the server's DNS checks). */
export function newsFeedUrlProblem(
  raw: string | URL,
  entries: readonly string[] = NEWS_FEED_ALLOWLIST
): NewsFeedUrlProblem | null {
  let url: URL;
  try {
    url = typeof raw === 'string' ? new URL(raw.trim()) : raw;
  } catch {
    return 'invalid-url';
  }
  if (url.protocol !== 'https:') return 'scheme';
  if (url.username || url.password) return 'credentials';
  // https' default port is dropped by URL, so any remaining value is not 443
  if (url.port !== '') return 'port';
  if (url.hostname.endsWith('.')) return 'host-not-allowed';
  return entries.some(entry => allowedByEntry(url, entry))
    ? null
    : 'host-not-allowed';
}

/** True when some entry could allow a URL on this host (a hint, such as the robots.txt link). */
export function isAllowedNewsFeedHost(
  host: string,
  entries: readonly string[] = NEWS_FEED_ALLOWLIST
): boolean {
  const h = host.toLowerCase();
  return entries.some(entry => {
    const slash = entry.indexOf('/');
    const entryHost = slash < 0 ? entry : entry.slice(0, slash);
    return h === entryHost || (slash < 0 && h.endsWith(`.${entryHost}`));
  });
}

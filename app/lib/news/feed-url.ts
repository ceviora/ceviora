/**
 * The one check of a news feed URL (ADR-0024). `checkOutboundUrl` (https, no userinfo, not a
 * blocked host or IP literal) plus: port 443 only, and the host must be a listed domain or a subdomain of one in
 * NEWS_FEED_ALLOWLIST (host-allowlist.ts). The allowlist is enforced in every environment: it stays in code, so a
 * SUPER_ADMIN cannot open an arbitrary host (DNS rebinding is pinned by safeOutboundFetch; each source's terms are
 * still checked one by one, ADR-0024).
 *
 * It runs when a feed is written (the API) and again before every request of a fetch, every redirect hop included
 * (`NEWS_FEED_URL_OPTIONS` goes to safeOutboundFetch).
 * The failure is an UnsafeOutboundUrlError whose `code` is a closed word; nothing about the host or the address.
 */
import {
  NEWS_FEED_ALLOWLIST,
  isAllowedNewsFeedHost,
  newsFeedUrlProblem,
} from './host-allowlist';
import {
  UnsafeOutboundUrlError,
  checkOutboundUrl,
  type OutboundUrlOptions,
} from '@/lib/security/outbound-url';

/** At most this many registered feeds. With the worst case in rss-crawler.ts a full run stays far under the 30 minute tick. */
export const MAX_NEWS_FEEDS = 30;

/** The RSS job runs every 30 minutes (RSS_CRON's default); the worst case of a run is bounded below this (rss-crawler.ts). */
export const RSS_TICK_MS = 30 * 60 * 1000;

export const newsFeedAllowedDomains = (): readonly string[] =>
  NEWS_FEED_ALLOWLIST;

export { isAllowedNewsFeedHost, newsFeedUrlProblem };

/** The rule is newsFeedUrlProblem (host-allowlist.ts), the same one the registration form applies. */
function extraCheck(url: URL): void {
  const problem = newsFeedUrlProblem(url);
  if (problem) throw new UnsafeOutboundUrlError(problem);
}

/** Pass to `safeOutboundFetch(url, init, { ...NEWS_FEED_URL_OPTIONS })` so every hop is checked. */
export const NEWS_FEED_URL_OPTIONS: Pick<OutboundUrlOptions, 'extraCheck'> = {
  extraCheck,
};

/**
 * For the robots.txt of a feed's host (and each redirect hop of it): the same rule with the path left out. An entry of
 * the allowlist that names a path (`feeds.feedburner.com/TheHackersNews`) allows that host EXACTLY here (not its
 * subdomains: feedburner serves other publishers), because /robots.txt is not under that path. A domain entry allows the
 * domain and its subdomains, as for a feed. https, port 443, no userinfo and the public-address check apply to every hop.
 */
const ROBOTS_DOMAIN_ENTRIES: readonly string[] = NEWS_FEED_ALLOWLIST.filter(
  entry => !entry.includes('/')
);
const ROBOTS_EXACT_HOSTS: ReadonlySet<string> = new Set(
  NEWS_FEED_ALLOWLIST.filter(entry => entry.includes('/')).map(
    entry => entry.split('/')[0] as string
  )
);

export const NEWS_ROBOTS_URL_OPTIONS: Pick<OutboundUrlOptions, 'extraCheck'> = {
  extraCheck(url: URL): void {
    const host = url.hostname.toLowerCase();
    // the shape (scheme, credentials, port, trailing dot) against this very host; the host rule is below
    const problem = newsFeedUrlProblem(url, [host]);
    if (problem) throw new UnsafeOutboundUrlError(problem);
    if (
      !ROBOTS_EXACT_HOSTS.has(host) &&
      !isAllowedNewsFeedHost(host, ROBOTS_DOMAIN_ENTRIES)
    )
      throw new UnsafeOutboundUrlError('host-not-allowed');
  },
};

/** The parsed URL, or throws UnsafeOutboundUrlError (no DNS here; the fetch resolves and checks addresses). */
export function checkNewsFeedUrl(raw: unknown): URL {
  return checkOutboundUrl(raw, NEWS_FEED_URL_OPTIONS);
}

/** The refusal reasons the API may return (a closed vocabulary). */
const REASONS = new Set([
  'invalid-url',
  'scheme',
  'credentials',
  'port',
  'host-not-allowed',
  'blocked-host',
  'blocked-address',
]);

/** The code of a refused URL for a response or a log; an unknown code is `invalid-url`. */
export function urlRefusalReason(error: unknown): string {
  return error instanceof UnsafeOutboundUrlError && REASONS.has(error.code)
    ? error.code
    : 'invalid-url';
}

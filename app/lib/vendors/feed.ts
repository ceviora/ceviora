/**
 * ADR-0024 pillar 2: reading a vendor's RSS / Atom feed.
 *
 * Fetch: `safeOutboundFetch` with `allowedHosts` = the vendor's `domains` (https only, every address a name resolves to
 * checked, every redirect hop checked against the same list), one timeout for the whole exchange, and a cap on the
 * bytes read (the body is cancelled when it passes the cap; a declared Content-Length over the cap is refused before
 * reading). No credentials or cookies are sent.
 *
 * XML: a document with a DTD (`<!DOCTYPE`) or an entity declaration is refused before parsing (no external entity, no
 * entity expansion: the parser is never given one), the text is capped, and only the fields of an item that are used
 * are read. `xml2js` sits on `sax`, which does not expand declared entities; the refusal is what makes that a rule
 * of this code instead of a property of the dependency.
 */
import { Parser } from 'xml2js';
import {
  readLimitedResponse,
  hasXmlDtd,
} from '@/lib/http/read-limited-response';
import {
  safeOutboundFetch,
  type OutboundUrlOptions,
} from '@/lib/security/outbound-url';

export const FEED_MAX_BYTES = 1_000_000;
export const FEED_TIMEOUT_MS = 10_000;
export const FEED_MAX_ITEMS = 100;

export class FeedError extends Error {
  constructor(
    public readonly code:
      | 'http-status'
      | 'too-large'
      | 'dtd-not-allowed'
      | 'invalid-xml'
      | 'unsupported-format'
  ) {
    super(`feed refused: ${code}`);
    this.name = 'FeedError';
  }
}

export interface FeedItem {
  title: string;
  /** guid (RSS) or id (Atom); may be empty. */
  guid: string;
  link: string;
  publishedAt: Date | null;
}

export type SafeFetch = typeof safeOutboundFetch;

export interface FetchFeedOptions {
  domains: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  /** Tests: replace the guarded fetch, the resolver or the transport. */
  safeFetch?: SafeFetch;
  lookup?: OutboundUrlOptions['lookup'];
  fetchImpl?: typeof fetch;
}

/** The body of the feed at `url`. Throws UnsafeOutboundUrlError (destination), FeedError (status, size) or a network error. */
export async function fetchFeedText(
  url: string,
  options: FetchFeedOptions
): Promise<string> {
  const maxBytes = options.maxBytes ?? FEED_MAX_BYTES;
  const safeFetch = options.safeFetch ?? safeOutboundFetch;
  const response = await safeFetch(
    url,
    {
      method: 'GET',
      headers: {
        accept:
          'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
      },
      credentials: 'omit',
      signal: AbortSignal.timeout(options.timeoutMs ?? FEED_TIMEOUT_MS),
    },
    {
      allowedHosts: options.domains,
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    }
  );
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new FeedError('http-status');
  }
  const bytes = await readLimitedResponse(
    response,
    maxBytes,
    () => new FeedError('too-large')
  );
  return bytes.toString('utf8');
}

/** The text of a parsed node: a string, or `{ _: text, $: attributes }`. */
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return textOf(node[0]);
  if (
    node &&
    typeof node === 'object' &&
    typeof (node as { _?: unknown })._ === 'string'
  )
    return (node as { _: string })._;
  return '';
}

function dateOf(node: unknown): Date | null {
  const text = textOf(node).trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The `href` of the Atom link that points at the entry (rel "alternate" or none), else the first one. */
function atomLink(links: unknown): string {
  if (!Array.isArray(links)) return '';
  const hrefs = links
    .map(l => ({
      href: String((l as { $?: { href?: unknown } }).$?.href ?? ''),
      rel: String((l as { $?: { rel?: unknown } }).$?.rel ?? 'alternate'),
    }))
    .filter(l => l.href);
  return (hrefs.find(l => l.rel === 'alternate') ?? hrefs[0])?.href ?? '';
}

export async function parseFeed(
  xml: string,
  maxBytes = FEED_MAX_BYTES
): Promise<FeedItem[]> {
  if (Buffer.byteLength(xml) > maxBytes) throw new FeedError('too-large');
  if (hasXmlDtd(xml)) throw new FeedError('dtd-not-allowed');
  let doc: Record<string, any>;
  try {
    doc = await new Parser({
      strict: true,
      explicitArray: true,
      trim: true,
    }).parseStringPromise(xml);
  } catch {
    throw new FeedError('invalid-xml');
  }
  if (doc?.['rss']) {
    const items: any[] = doc['rss']?.channel?.[0]?.item ?? [];
    return items.slice(0, FEED_MAX_ITEMS).map(item => ({
      title: textOf(item.title),
      guid: textOf(item.guid),
      link: textOf(item.link),
      publishedAt: dateOf(item.pubDate),
    }));
  }
  if (doc?.['feed']) {
    const entries: any[] = doc['feed']?.entry ?? [];
    return entries.slice(0, FEED_MAX_ITEMS).map(entry => ({
      title: textOf(entry.title),
      guid: textOf(entry.id),
      link: atomLink(entry.link),
      publishedAt: dateOf(entry.published) ?? dateOf(entry.updated),
    }));
  }
  throw new FeedError('unsupported-format');
}

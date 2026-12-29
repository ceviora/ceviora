/**
 * RSS Feed Crawler
 * Fetches and processes RSS feeds from security sources.
 *
 * The feed list comes from the caller (processRSSFetchJob): the registered, active RSS rows of security_news_sources.
 * Every item belongs to a registered source (`sourceId`):
 * this module never creates a source. Each feed's outcome is written back to its row (see recordResult).
 */

import Parser from 'rss-parser';
import { prisma } from '@/app/lib/prisma';
import { UNDATED } from '@/app/lib/vendors/incidents';
import { logger } from '@/app/lib/monitoring/logger';
import { withTimeout } from './with-timeout';
import { z } from 'zod';
import {
  UnsafeOutboundUrlError,
  pinnedFetch,
  safeOutboundFetch,
} from '@/lib/security/outbound-url';
import { MAX_NEWS_FEEDS, NEWS_FEED_URL_OPTIONS, RSS_TICK_MS } from './feed-url';
import { buildUserAgent } from './user-agent';
import { RobotsChecker, type RobotsGate } from './robots-gate';
import type { RSSFeedConfig } from './feed-config';
import { readItemDate, tolerateAtomDates } from './item-date';
import {
  FeedFetchError,
  classifyFetchError,
  httpStatusCode,
  type FetchErrorCode,
  type FetchStatus,
} from './fetch-result';
import {
  readLimitedResponse,
  decodeBody,
  hasXmlDtd,
} from '@/lib/http/read-limited-response';
import {
  RedisFeedValidatorStore,
  type FeedValidators,
  type FeedValidatorStore,
} from './rss-validator-store';
import pkg from '@/package.json';
import {
  crawlerExecutions,
  itemsCrawled,
  crawlerDuration,
} from '@/app/lib/monitoring/metrics';
// import { SecurityNews } from '@/lib/generated/prisma/browser';

export type { RSSFeedConfig };
export { FeedFetchError };

/**
 * What is stored of an item: a title and a link (and the dates and identifiers). Never the feed's
 * own text, not even an excerpt (the User's decision: title and link only). The limits keep one feed from filling the
 * table: at most this many items per run, and a title cut or a link dropped past these lengths.
 */
export const MAX_ITEMS_PER_FEED = 200;
export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2048;

/** One attempt (every redirect hop and the body read share this deadline). */
export const FETCH_TIMEOUT_MS = 30000;
/**
 * The whole network phase of one feed (DNS, every attempt, the retry delays) is cut at this, so a feed that hangs
 * cannot cost more, whatever the retries.
 */
export const FEED_NETWORK_BUDGET_MS = 40_000;
/** What storing a feed's items and its result may take (a few hundred rows of small writes; not enforced). */
export const FEED_PROCESSING_ALLOWANCE_MS = 10_000;
/** The pause between two feeds. */
export const FEED_GAP_MS = 500;
/**
 * The longest one feed can take in a run. INVARIANT (checked in tests/unit/crawlers/rss-result-and-budget.test.ts):
 * MAX_NEWS_FEEDS (30) x FEED_WORST_CASE_MS (50.5 s) = 25.25 minutes < 30 minutes, the RSS tick (RSS_CRON), so one
 * run ends before the next is due even when every feed is at its worst. Raise the feed limit or a budget only
 * together with this.
 */
export const FEED_WORST_CASE_MS =
  FEED_NETWORK_BUDGET_MS + FEED_PROCESSING_ALLOWANCE_MS + FEED_GAP_MS;
export { RSS_TICK_MS };
export const WORST_CASE_RUN_MS = MAX_NEWS_FEEDS * FEED_WORST_CASE_MS;
/** A feed body larger than this is refused (read as a stream, never buffered past the limit). */
export const MAX_FEED_BYTES = 5 * 1024 * 1024;
/**
 * Larger body limits for single feed URLs whose body is known to exceed MAX_FEED_BYTES. Decided by the exact URL only,
 * whether the row came from the seed or from the admin screen (a URL registered there is normalized by
 * `checkNewsFeedUrl`, so the same resource gets the same limit; any other URL keeps MAX_FEED_BYTES). A test keeps every
 * key equal to a URL in the seed's list (prisma/seed-news-feeds.ts).
 * The CISA feed of all advisories was 5.3 MiB uncompressed on 2026-11-14 (about 122 KB as gzip on the wire), so it gets
 * 8 MiB, not more: rss-parser parses synchronously outside the network budget. A body over
 * FEED_SIZE_WARN_RATIO of its limit is logged, so the next increase is seen before it fails.
 */
export const FEED_BYTE_LIMIT_OVERRIDES: ReadonlyMap<string, number> = new Map([
  ['https://www.cisa.gov/cybersecurity-advisories/all.xml', 8 * 1024 * 1024],
]);
/** A body larger than this share of its limit is logged as a warning. */
export const FEED_SIZE_WARN_RATIO = 0.8;

/**
 * The body limit of one feed. The larger limit applies only when the response came from the listed URL itself (the
 * final hop of a redirect chain is the same URL); a redirect to another host keeps MAX_FEED_BYTES.
 */
export function feedByteLimit(url: string, finalUrl: string = url): number {
  if (finalUrl !== url) return MAX_FEED_BYTES;
  return FEED_BYTE_LIMIT_OVERRIDES.get(url) ?? MAX_FEED_BYTES;
}

export { buildUserAgent };

function isRetryable(error: unknown): boolean {
  // a refused destination will not change on retry; a failed lookup can
  if (error instanceof UnsafeOutboundUrlError)
    return error.code === 'dns-failure';
  if (error instanceof FeedFetchError) return error.retryable;
  // a feed that timed out is slow, and a retry costs the same again
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
    return false;
  return true;
}

/** The request headers: identity, and the validators of the last successful sync (no Cache-Control). */
export function buildRequestHeaders(
  userAgent: string,
  previous: FeedValidators | null
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/rss+xml, application/xml, text/xml, */*',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  if (previous?.etag) headers['If-None-Match'] = previous.etag;
  if (previous?.lastModified)
    headers['If-Modified-Since'] = previous.lastModified;
  return headers;
}

/**
 * What a response means. 'ok': read the body. 'not-modified': nothing to do. Anything else throws:
 * 429 / 503 end this run's attempts for the feed (Retry-After is logged), 4xx other than 408 are not retried,
 * 408 and 5xx are. A 304 to a request that carried no condition is an error, not "unchanged".
 */
export async function judgeResponse(
  response: Response,
  conditional: boolean,
  feedName: string
): Promise<'ok' | 'not-modified'> {
  const { status } = response;
  if (status === 304 && conditional) {
    await response.body?.cancel().catch(() => undefined);
    return 'not-modified';
  }
  if (response.ok) return 'ok';
  await response.body?.cancel().catch(() => undefined);
  if (status === 304)
    throw new FeedFetchError(
      '304 to an unconditional request',
      false,
      'unexpected-304'
    );
  if (status === 429 || status === 503) {
    logger.warn('[RSSCrawler] feed asked us to back off', {
      feedName,
      status,
      retryAfter: (response.headers.get('retry-after') ?? '').slice(0, 100),
    });
    throw new FeedFetchError(
      `Status code ${status}`,
      false,
      httpStatusCode(status)
    );
  }
  const retryable = status === 408 || status >= 500;
  throw new FeedFetchError(
    `Status code ${status}`,
    retryable,
    httpStatusCode(status)
  );
}

export interface RSSCrawlerDeps {
  fetchImpl?: typeof fetch;
  validators?: FeedValidatorStore;
  /** The robots.txt check run before every request of a fetch (tests inject one; the default reads robots.txt). */
  robots?: RobotsGate;
  /** DNS resolver for the redirect / private-address check (tests). */
  lookup?: (host: string) => Promise<Array<{ address: string }>>;
}

const itemTitle = (value: unknown): string | null =>
  typeof value === 'string' && value.trim()
    ? value.slice(0, MAX_TITLE_CHARS)
    : null;
/**
 * The item link is stored (and later shown as a link): only an absolute http(s) URL passes, and the normalised `href`
 * is what is kept (the form URL parsed: surrounding whitespace and tabs / newlines inside are gone). javascript:, data:,
 * relative and protocol-relative values become null. A link whose href is longer than the limit is dropped, not cut
 * (a cut URL points somewhere else).
 */
const itemLink = (value: unknown): string | null => {
  // Twice the limit before parsing: leading / trailing spaces and line breaks that the URL parser drops may make the
  // raw value longer than its href; the real limit is checked on the href below. The bound keeps parsing cheap.
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS * 2)
    return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.href.length <= MAX_URL_CHARS ? url.href : null;
  } catch {
    return null;
  }
};

export class RSSCrawler {
  private parser: Parser;
  private readonly userAgent: string;
  private readonly deps: RSSCrawlerDeps;
  private validators: FeedValidatorStore | undefined;
  private robots: RobotsGate | undefined;
  private contactLogged = false;
  private readonly maxRetries = 3;
  private readonly retryDelay = 1000; // ms

  constructor(deps: RSSCrawlerDeps = {}) {
    this.deps = deps;
    this.validators = deps.validators;
    this.robots = deps.robots;
    this.userAgent = buildUserAgent();
    // Only parseString is used: the fetch is ours (conditional request, redirect and size checks).
    this.parser = tolerateAtomDates(new Parser());
  }

  private getValidators(): FeedValidatorStore {
    this.validators ??= new RedisFeedValidatorStore();
    return this.validators;
  }

  private getRobots(): RobotsGate {
    this.robots ??= new RobotsChecker({
      userAgent: this.userAgent,
      // the same fetch the feed request uses (looked up at call time: a test may replace the global after construction)
      fetchImpl: (input, init) =>
        (this.deps.fetchImpl ?? pinnedFetch)(String(input), init),
      lookup: this.deps.lookup,
    });
    return this.robots;
  }

  /**
   * The fetch with the robots.txt check in front of every request: safeOutboundFetch calls it once per hop, after the
   * URL (and its addresses) passed the SSRF checks, so a redirect to another host is checked against that host's rules.
   */
  private robotsAwareFetch(): typeof fetch {
    const doFetch = this.deps.fetchImpl ?? pinnedFetch;
    const gate = this.getRobots();
    // safeOutboundFetch always passes the validated URL as a string
    return async (input, init) => {
      await gate.assertAllowed(
        new URL(String(input)),
        init?.signal ?? undefined
      );
      return doFetch(String(input), init);
    };
  }

  /**
   * Fetch a feed with If-None-Match / If-Modified-Since from the last successful sync. Returns null on 304.
   * Redirects are followed by hand (at most 3; each hop must be https, port 443, a host of the news allowlist and
   * resolve to public addresses only: NEWS_FEED_URL_OPTIONS runs before every request) and robots.txt allows each hop.
   */
  private async fetchFeed(
    feedConfig: RSSFeedConfig,
    timeoutMs: number
  ): Promise<{
    body: string;
    validators: FeedValidators;
  } | null> {
    if (!this.contactLogged) {
      this.contactLogged = true;
      // whether it is set, never the value
      const configured = this.userAgent.includes(' (+');
      logger.info('[RSSCrawler] contact URL in User-Agent', { configured });
      // a feed's owner cannot reach us: registration is refused without it, but the registered feeds are still fetched
      if (!configured)
        logger.warn(
          '[RSSCrawler] CEVIORA_CONTACT_URL is not set; the fetch carries no contact'
        );
    }
    const previous = await this.getValidators().get(feedConfig.url);
    const conditional = Boolean(previous?.etag || previous?.lastModified);
    const response = await safeOutboundFetch(
      feedConfig.url,
      {
        headers: buildRequestHeaders(this.userAgent, previous),
        signal: AbortSignal.timeout(timeoutMs),
      },
      {
        fetchImpl: this.robotsAwareFetch(),
        lookup: this.deps.lookup,
        ...NEWS_FEED_URL_OPTIONS,
      }
    );
    if (
      (await judgeResponse(response, conditional, feedConfig.name)) ===
      'not-modified'
    )
      return null;

    const limit = feedByteLimit(feedConfig.url, response.url || '');
    const bytes = await readLimitedResponse(
      response,
      limit,
      () =>
        new FeedFetchError(
          'Feed body exceeds the size limit',
          false,
          'too-large'
        )
    );
    if (bytes.byteLength > limit * FEED_SIZE_WARN_RATIO)
      logger.warn('[RSSCrawler] feed body is close to its size limit', {
        feed: feedConfig.name,
        bytes: bytes.byteLength,
        limit,
      });
    const body = decodeBody(bytes, response.headers.get('content-type'));
    if (hasXmlDtd(body))
      throw new FeedFetchError(
        'Feed has a DTD or entity declaration',
        false,
        'dtd'
      );
    return {
      body,
      validators: {
        etag: response.headers.get('etag') ?? undefined,
        lastModified: response.headers.get('last-modified') ?? undefined,
      },
    };
  }

  /**
   * Write one feed's outcome to its source row (a feed without a `sourceId` has none). `lastFetchedAt` is the time of
   * the attempt; `lastSuccessAt` moves on ok and not_modified; `lastItemCount` on ok, and on a partial read (how many
   * items are stored, old ones included, although others failed). A failure of this write is logged and never fails the run.
   */
  private async recordResult(
    feedConfig: RSSFeedConfig,
    status: FetchStatus,
    errorCode: FetchErrorCode | null,
    itemCount: number
  ): Promise<void> {
    if (!feedConfig.sourceId) return;
    const now = new Date();
    try {
      await prisma.securityNewsSource.update({
        where: { id: feedConfig.sourceId },
        data: {
          lastFetchedAt: now,
          lastFetchStatus: status,
          lastFetchError: errorCode,
          ...(status !== 'error' ? { lastSuccessAt: now } : {}),
          ...(status === 'ok' || errorCode === 'partial'
            ? { lastItemCount: itemCount }
            : {}),
        },
      });
    } catch (error) {
      logger.warn('[RSSCrawler] could not record the fetch result', {
        feedName: feedConfig.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Sync the given RSS feeds, one after the other. Time: every feed is bounded by FEED_WORST_CASE_MS, so a run of at
   * most MAX_NEWS_FEEDS feeds ends within WORST_CASE_RUN_MS (< the 30 minute RSS tick).
   */
  async syncAll(feeds: RSSFeedConfig[]): Promise<{
    processed: number;
    errors: number;
    feeds: {
      name: string;
      items: number;
      failed?: number;
      notModified?: boolean;
      error?: string;
    }[];
  }> {
    logger.debug(`[RSSCrawler] Starting sync of ${feeds.length} feeds`);
    const startTime = Date.now();

    let totalProcessed = 0;
    let totalErrors = 0;
    const feedResults: {
      name: string;
      items: number;
      failed?: number;
      notModified?: boolean;
      error?: string;
    }[] = [];

    for (const feedConfig of feeds) {
      try {
        const result = await this.syncFeed(feedConfig);
        totalProcessed += result.processed;
        if (result.notModified) {
          feedResults.push({
            name: feedConfig.name,
            items: 0,
            notModified: true,
          });
          itemsCrawled.inc({ source: 'rss', status: 'not_modified' }, 1);
          await this.recordResult(feedConfig, 'not_modified', null, 0);
        } else {
          feedResults.push({
            name: feedConfig.name,
            items: result.processed,
            ...(result.failed ? { failed: result.failed } : {}),
          });
          itemsCrawled.inc(
            { source: 'rss', status: 'success' },
            result.processed
          );
          // items that did not save are errors too, not silently missing from the totals
          if (result.failed) {
            totalErrors++;
            itemsCrawled.inc({ source: 'rss', status: 'error' }, result.failed);
            await this.recordResult(
              feedConfig,
              'error',
              'partial',
              result.processed
            );
          } else {
            await this.recordResult(feedConfig, 'ok', null, result.processed);
          }
        }
      } catch (error) {
        totalErrors++;
        // the code only: a message can carry a host, an address or library text
        const code = classifyFetchError(error);
        logger.error(`[RSSCrawler] Error syncing ${feedConfig.name}`, {
          code,
        });

        feedResults.push({ name: feedConfig.name, items: 0, error: code });
        itemsCrawled.inc({ source: 'rss', status: 'error' }, 1);
        await this.recordResult(feedConfig, 'error', code, 0);
      }

      // Small delay between feeds to avoid overwhelming sources
      await this.delay(FEED_GAP_MS);
    }

    const duration = Date.now() - startTime;
    crawlerDuration.observe({ source: 'rss' }, duration / 1000);
    crawlerExecutions.inc({
      source: 'rss',
      status: totalErrors > 0 ? 'partial' : 'success',
    });

    logger.debug(
      `[RSSCrawler] Sync complete. Processed: ${totalProcessed}, Errors: ${totalErrors}, Duration: ${duration}ms`
    );

    return {
      processed: totalProcessed,
      errors: totalErrors,
      feeds: feedResults,
    };
  }

  /** Store each item; one that fails is logged and counted, the others still go in. */
  private async processItems(
    items: unknown[],
    feedConfig: RSSFeedConfig
  ): Promise<{ processed: number; failed: number }> {
    let processed = 0;
    let failed = 0;
    if (items.length > MAX_ITEMS_PER_FEED)
      logger.warn(
        '[RSSCrawler] a feed has more items than the limit; the rest are ignored',
        { feedName: feedConfig.name, limit: MAX_ITEMS_PER_FEED }
      );
    for (const item of items.slice(0, MAX_ITEMS_PER_FEED)) {
      try {
        if ((await this.processItem(item, feedConfig)) === 'stored')
          processed++;
      } catch (error) {
        failed++;
        logger.error(
          `[RSSCrawler] Error processing item from ${feedConfig.name}:`,
          {
            error: error instanceof Error ? error : new Error(String(error)),
            feedName: feedConfig.name,
            feedUrl: feedConfig.url,
            timestamp: new Date().toISOString(),
          }
        );
      }
    }
    return { processed, failed };
  }

  /**
   * Keep the validators only when every item was stored: otherwise the next 304 would skip the items that failed.
   * A 200 without a usable validator drops the old value (it no longer describes what the feed serves).
   */
  private async recordValidators(
    feedConfig: RSSFeedConfig,
    validators: FeedValidators,
    failed: number
  ): Promise<void> {
    if (failed > 0) {
      logger.warn(
        `[RSSCrawler] ${failed} item(s) failed for ${feedConfig.name}; validators not saved`
      );
      return;
    }
    const store = this.getValidators();
    if (validators.etag || validators.lastModified)
      await store.set(feedConfig.url, validators);
    else await store.delete(feedConfig.url);
  }

  /**
   * Sync a single RSS feed. The network phase (all attempts, the DNS lookups, the retry delays) is held to
   * FEED_NETWORK_BUDGET_MS.
   */
  async syncFeed(
    feedConfig: RSSFeedConfig
  ): Promise<{ processed: number; failed?: number; notModified?: boolean }> {
    logger.debug(
      `[RSSCrawler] Syncing feed: ${feedConfig.name} from ${feedConfig.url}`
    );

    let attempt = 0;
    let lastError: Error | null = null;
    const deadline = Date.now() + FEED_NETWORK_BUDGET_MS;

    while (attempt < this.maxRetries) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        // the work is aborted by its own signal; this also covers the DNS lookups, which the signal does not
        const fetched = await withTimeout(
          this.fetchFeed(feedConfig, Math.min(FETCH_TIMEOUT_MS, remaining)),
          remaining,
          () =>
            new FeedFetchError('Feed network budget exceeded', false, 'timeout')
        );
        if (!fetched) {
          logger.debug(`[RSSCrawler] ${feedConfig.name} not modified (304)`);
          return { processed: 0, notModified: true };
        }
        let feed: { items?: unknown[] };
        try {
          feed = await this.parser.parseString(fetched.body);
        } catch {
          throw new FeedFetchError('Feed could not be parsed', true, 'parse');
        }
        const { processed, failed } = await this.processItems(
          feed.items ?? [],
          feedConfig
        );
        await this.recordValidators(feedConfig, fetched.validators, failed);

        logger.debug(
          `[RSSCrawler] Processed ${processed} items from ${feedConfig.name}`
        );
        return { processed, failed };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!isRetryable(error)) throw lastError;
        attempt++;

        if (attempt < this.maxRetries) {
          logger.warn(
            `[RSSCrawler] Retry ${attempt}/${this.maxRetries} for ${feedConfig.name} after error`,
            {
              code: classifyFetchError(error),
              attempt,
              maxRetries: this.maxRetries,
              feedName: feedConfig.name,
            }
          );
          await this.delay(
            Math.min(
              this.retryDelay * attempt,
              Math.max(0, deadline - Date.now())
            )
          );
        }
      }
    }

    throw (
      lastError ??
      new FeedFetchError('Feed network budget exceeded', false, 'timeout')
    );
  }

  /**
   * Process a single RSS item into its registered source: an upsert on (sourceId, externalId). An item with no
   * guid and no link has no identity and is dropped. The same guid in another source is another row.
   */
  private async processItem(
    item: any,
    feedConfig: RSSFeedConfig
  ): Promise<'stored' | 'skipped'> {
    const sourceId = feedConfig.sourceId;
    if (!sourceId) throw new Error('Feed has no source');
    const externalId = String(item.guid || item.link || '').slice(0, 500);
    if (!externalId) return 'skipped';
    const key = { sourceId_externalId: { sourceId, externalId } };
    // rss-parser has the date of RSS 1.0 (dc:date) in `date`
    const publishedAt = readItemDate(item.pubDate || item.date);

    const existingItem = await prisma.securityNews.findUnique({
      where: key,
      select: {
        id: true,
        title: true,
        publishedAt: true,
        updatedAt: true,
      },
    });

    if (existingItem) {
      // Update if newer
      if (publishedAt && publishedAt > existingItem.updatedAt) {
        await prisma.securityNews.update({
          where: { id: existingItem.id },
          data: {
            title: itemTitle(item.title) ?? existingItem.title,
            publishedAt,
            updatedAt: new Date(),
          },
        });
      }
      return 'stored';
    }

    // Create the item (the upsert keeps a concurrent run from failing on the unique key)
    await prisma.securityNews.upsert({
      where: key,
      update: {},
      create: {
        sourceId,
        title: itemTitle(item.title) ?? 'Untitled',
        // no description: the feed's own text is not stored (title and link only)
        url: itemLink(item.link),
        externalId,
        // Without a date: it was not there at the last successful read, so it is newer than that. On the first read
        // nothing is known, and it is kept as undated: nobody is told about it (ADR-0024)
        publishedAt: publishedAt ?? feedConfig.lastSuccessAt ?? UNDATED,
      },
    });
    return 'stored';
  }

  /**
   * Delay helper
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Export singleton instance
export const rssCrawler = new RSSCrawler();

/**
 * ADR-0024 pillar 2: from a vendor's feed and from `SecurityNews` to rows of `vendor_incidents`.
 *
 * - A vendor's own RSS / Atom item whose title names the vendor (an alias) and says something was breached is
 *   `confirmed` / `vendor_official`: the vendor said it about itself.
 * - A `SecurityNews` item that matches by the same rule is `suspected` / `news` with `newsId`: a third party said it.
 * - Idempotent: `(vendorId, sourceKey)` is unique and rows are written with `skipDuplicates`, so reading the same feed
 *   (or the same news) again changes nothing. A feed item and a news item about the same event are two rows (different
 *   source keys); see `notify.ts` for what a team is told then.
 *
 * Everything that comes from outside passes `sanitize.ts` first. A vendor whose columns do not parse (`schemas.ts`) is
 * skipped, not fetched: a bad row must not become an outbound request.
 */
import { errorCode, errorName } from '@/app/lib/monitoring/error-code';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import {
  fetchFeedText,
  parseFeed,
  type FetchFeedOptions,
  type FeedItem,
} from './feed';
import {
  mentionsAlias,
  newsSaysIncident,
  titleMatchesVendorIncident,
} from './match';
import {
  cleanSourceKey,
  cleanTitle,
  derivedSourceKey,
  httpsUrlOnDomains,
  httpsUrlOrNull,
} from './sanitize';
import {
  parseAliases,
  parseDomains,
  parseVendorSources,
  type VendorSource,
} from './schemas';

/**
 * The publishedAt of an item that has no usable date (none, unparseable, or in the future). It is stored, so the item is
 * not lost, but it is far older than any notice window: no team is told about an incident whose date is unknown.
 */
export const UNDATED = new Date(0);

/**
 * How far back the stored news is read (by creation in our database). Long, because a vendor that is added or a term that is
 * new meets news that was stored before it: the breach of last month must be on the screen of a team that picks the vendor
 * today. It does not announce old news: a notice is made only within NOTICE_MAX_AGE_MS of the publication (notify.ts).
 */
export const NEWS_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;
export const NEWS_BATCH = 1000;

export interface ParsedVendor {
  id: string;
  slug: string;
  aliases: string[];
  domains: string[];
  sources: VendorSource[];
}

/**
 * The vendors whose aliases parse. A vendor whose `domains` or `sources` do not parse is kept for matching news
 * (`sources: []`, `domains: []`: nothing of it is ever fetched), and logged. A vendor with bad aliases cannot be matched.
 */
export async function loadVendors(db: PrismaClient): Promise<ParsedVendor[]> {
  const rows = await db.saasVendor.findMany({
    select: {
      id: true,
      slug: true,
      aliases: true,
      domains: true,
      sources: true,
    },
  });
  const out: ParsedVendor[] = [];
  for (const row of rows) {
    const aliases = parseAliases(row.aliases);
    if (!aliases) {
      logger.warn('Vendor skipped: its aliases do not parse', {
        metadata: { vendorId: row.id },
      });
      continue;
    }
    const domains = parseDomains(row.domains);
    const sources = domains
      ? parseVendorSources(row.sources, row.domains)
      : ({ ok: false } as const);
    if (!domains || !sources.ok) {
      logger.warn('Vendor not fetched: its domains or sources do not parse', {
        metadata: { vendorId: row.id, domains: !!domains, sources: sources.ok },
      });
      out.push({
        id: row.id,
        slug: row.slug,
        aliases,
        domains: domains ?? [],
        sources: [],
      });
      continue;
    }
    out.push({
      id: row.id,
      slug: row.slug,
      aliases,
      domains,
      sources: sources.value,
    });
  }
  return out;
}

export interface IncidentCandidate {
  sourceKey: string;
  sourceUrl: string;
  title: string;
  publishedAt: Date;
}

/**
 * The items of a feed that name the vendor and a breach, cleaned and ready to store. An item with no date, an
 * unparseable date or a date in the future is kept with `UNDATED` (and counted in `undated`). The link of an item is
 * used only when it is https on one of the vendor's domains; otherwise the feed's own URL stands in for it.
 */
export function candidatesFromFeed(
  items: readonly FeedItem[],
  vendor: Pick<ParsedVendor, 'aliases' | 'domains'>,
  feedUrl: string,
  now: Date
): { candidates: IncidentCandidate[]; undated: number } {
  const candidates: IncidentCandidate[] = [];
  let undated = 0;
  for (const item of items) {
    const title = cleanTitle(item.title);
    if (!title || !titleMatchesVendorIncident(title, vendor.aliases)) continue;
    const dated =
      item.publishedAt !== null && item.publishedAt.getTime() <= now.getTime();
    if (!dated) undated += 1;
    const sourceKey =
      cleanSourceKey(item.guid) ||
      cleanSourceKey(item.link) ||
      derivedSourceKey(title, dated ? item.publishedAt : null);
    candidates.push({
      sourceKey,
      sourceUrl: httpsUrlOnDomains(item.link, vendor.domains) ?? feedUrl,
      title,
      publishedAt: dated ? item.publishedAt! : UNDATED,
    });
  }
  return { candidates, undated };
}

export interface IngestResult {
  vendors: number;
  feedsFetched: number;
  feedsFailed: number;
  candidates: number;
  undated: number;
  created: number;
}

export interface IngestDeps {
  now?: Date;
  feed?: Omit<FetchFeedOptions, 'domains'>;
}

async function storeCandidates(
  db: PrismaClient,
  vendorId: string,
  kind: 'vendor_official' | 'news',
  confidence: 'confirmed' | 'suspected',
  candidates: Array<IncidentCandidate & { newsId?: string }>
): Promise<number> {
  if (candidates.length === 0) return 0;
  const result = await db.vendorIncident.createMany({
    data: candidates.map(c => ({
      vendorId,
      sourceKind: kind,
      sourceKey: c.sourceKey,
      sourceUrl: c.sourceUrl,
      newsId: c.newsId ?? null,
      title: c.title,
      publishedAt: c.publishedAt,
      confidence,
    })),
    skipDuplicates: true,
  });
  return result.count;
}

/** Reads every source of every vendor (one failing source does not stop the others) and stores the matching items. */
export async function ingestVendorFeeds(
  db: PrismaClient,
  vendors: readonly ParsedVendor[],
  deps: IngestDeps = {}
): Promise<IngestResult> {
  const now = deps.now ?? new Date();
  const result: IngestResult = {
    vendors: vendors.length,
    feedsFetched: 0,
    feedsFailed: 0,
    candidates: 0,
    undated: 0,
    created: 0,
  };
  for (const vendor of vendors) {
    for (const source of vendor.sources) {
      try {
        const xml = await fetchFeedText(source.url, {
          ...deps.feed,
          domains: vendor.domains,
        });
        const items = await parseFeed(xml, deps.feed?.maxBytes);
        result.feedsFetched += 1;
        const { candidates, undated } = candidatesFromFeed(
          items,
          vendor,
          source.url,
          now
        );
        result.candidates += candidates.length;
        result.undated += undated;
        result.created += await storeCandidates(
          db,
          vendor.id,
          'vendor_official',
          'confirmed',
          candidates
        );
      } catch (error) {
        result.feedsFailed += 1;
        // The error text can carry the URL of a redirect target: log the class and the code only
        logger.warn('Vendor feed not read', {
          metadata: {
            vendorId: vendor.id,
            kind: source.kind,
            error:
              error instanceof UnsafeOutboundUrlError
                ? `unsafe:${error.code}`
                : (errorCode(error) ?? errorName(error)),
          },
        });
      }
    }
  }
  return result;
}

/**
 * Stores a `suspected` incident for each `SecurityNews` of the lookback whose title matches a vendor. Reads every row of
 * the window, in pages by (createdAt, id), so a busy week does not hide the news that matters.
 */
export async function ingestVendorNews(
  db: PrismaClient,
  vendors: readonly ParsedVendor[],
  deps: Pick<IngestDeps, 'now'> & { batch?: number } = {}
): Promise<{ candidates: number; created: number }> {
  const now = deps.now ?? new Date();
  const batch = deps.batch ?? NEWS_BATCH;
  if (vendors.length === 0) return { candidates: 0, created: 0 };
  const since = new Date(now.getTime() - NEWS_LOOKBACK_MS);
  let candidates = 0;
  let created = 0;
  let cursor: string | undefined;
  for (;;) {
    const news = await db.securityNews.findMany({
      // an article of an unregistered (removed) feed is not a source of incidents; a stopped feed's articles still are
      where: {
        createdAt: { gte: since },
        source: { registeredAt: { not: null } },
      },
      select: {
        id: true,
        title: true,
        url: true,
        publishedAt: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: batch,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    // Few titles say that something happened: only those are compared with every vendor
    const incidents = news.flatMap(item => {
      const title = cleanTitle(item.title);
      return title && newsSaysIncident(title) ? [{ item, title }] : [];
    });
    for (const vendor of vendors) {
      const rows: Array<IncidentCandidate & { newsId: string }> = [];
      for (const { item, title } of incidents) {
        if (!mentionsAlias(title, vendor.aliases)) continue;
        rows.push({
          newsId: item.id,
          sourceKey: `news:${item.id}`,
          sourceUrl: httpsUrlOrNull(item.url) ?? '',
          title,
          // A date in the future is a mistake of the feed: the article was there when it was stored, however long ago
          publishedAt:
            item.publishedAt.getTime() <= now.getTime()
              ? item.publishedAt
              : new Date(Math.min(item.createdAt.getTime(), now.getTime())),
        });
      }
      candidates += rows.length;
      created += await storeCandidates(
        db,
        vendor.id,
        'news',
        'suspected',
        rows
      );
    }
    if (news.length < batch) break;
    cursor = news[news.length - 1]!.id;
  }
  return { candidates, created };
}

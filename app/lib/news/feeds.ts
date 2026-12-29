/**
 * The registry of news feeds: security_news_sources rows with `registeredAt` set (ADR-0024).
 *
 * - `registeredAt` null is a legacy row: not listed, not fetched. A DELETE is "unregister" (registeredAt = null,
 *   isActive = false); the row stays, because security_news.source is ON DELETE CASCADE.
 * - A write checks the URL again (checkNewsFeedUrl) and writes an audit row in the same transaction.
 * - The reads and writes of this module name their columns with an explicit `select`.
 */
import { Prisma } from '@/lib/generated/prisma/client';
import {
  recordAudit,
  type AuditContext,
  type Db,
} from '@/app/lib/supply-chain/management';
import { logger } from '@/app/lib/monitoring/logger';
import {
  MAX_NEWS_FEEDS,
  RSS_TICK_MS,
  checkNewsFeedUrl,
  urlRefusalReason,
} from './feed-url';
import type { RSSFeedConfig } from './feed-config';
import { buildUserAgent } from './user-agent';

/** A job payload for one feed (the job after a registration carries a feedId); the regular tick has none. */
export function isSingleFeedPayload(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as Record<string, unknown>)['feedId'] !== undefined
  );
}

/** Explicit on purpose: only these columns reach a response. */
export const FEED_SELECT = {
  id: true,
  name: true,
  url: true,
  type: true,
  isActive: true,
  registeredAt: true,
  lastFetchedAt: true,
  lastSuccessAt: true,
  lastFetchStatus: true,
  lastFetchError: true,
  lastItemCount: true,
} as const satisfies Prisma.SecurityNewsSourceSelect;

type FeedRow = Prisma.SecurityNewsSourceGetPayload<{
  select: typeof FEED_SELECT;
}>;

/** What the API returns for one feed (dates as ISO strings). */
export interface NewsFeedView {
  id: string;
  name: string;
  url: string | null;
  type: string;
  isActive: boolean;
  registeredAt: string | null;
  lastFetchedAt: string | null;
  lastSuccessAt: string | null;
  lastFetchStatus: string | null;
  lastFetchError: string | null;
  lastItemCount: number | null;
}

const iso = (date: Date | null): string | null =>
  date ? date.toISOString() : null;

export function toFeedView(row: FeedRow): NewsFeedView {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    type: row.type,
    isActive: row.isActive,
    registeredAt: iso(row.registeredAt),
    lastFetchedAt: iso(row.lastFetchedAt),
    lastSuccessAt: iso(row.lastSuccessAt),
    lastFetchStatus: row.lastFetchStatus,
    lastFetchError: row.lastFetchError,
    lastItemCount: row.lastItemCount,
  };
}

export async function listRegisteredFeeds(db: Db): Promise<NewsFeedView[]> {
  const rows = await db.securityNewsSource.findMany({
    where: { registeredAt: { not: null } },
    select: FEED_SELECT,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return rows.map(toFeedView);
}

/** The columns of a legacy row that a registration clears (the previous fetch state). */
const CLEARED = {
  lastFetchedAt: null,
  lastSuccessAt: null,
  lastFetchStatus: null,
  lastFetchError: null,
  lastItemCount: null,
} as const;

/** Serializes every registration, so the limit and the unique URL are checked against a settled set. */
async function lockRegistry(db: Db): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('news_feed_registry'))`;
}

// The results are discriminated by a string `status`: the project's wider type check (tsconfig.full.json) does not
// narrow a union on a boolean.
export type CreateFeedResult =
  | {
      status: 'ok';
      feed: NewsFeedView;
      adopted: boolean;
      replacedUrl: string | null;
    }
  | { status: 'url-not-allowed'; detail: string }
  | { status: 'name-taken' | 'url-taken' | 'limit' };

/**
 * Register a feed (SUPER_ADMIN). A legacy row of the same name is taken over: its URL is checked again like any
 * other, its fetch state is cleared, it is registered and active. Call inside a transaction.
 */
export async function createFeed(
  db: Db,
  input: { name: string; url: string },
  audit: AuditContext,
  now: Date = new Date()
): Promise<CreateFeedResult> {
  let url: string;
  try {
    url = checkNewsFeedUrl(input.url).toString();
  } catch (error) {
    return { status: 'url-not-allowed', detail: urlRefusalReason(error) };
  }
  await lockRegistry(db);

  const registered = await db.securityNewsSource.count({
    where: { registeredAt: { not: null } },
  });
  if (registered >= MAX_NEWS_FEEDS) return { status: 'limit' };

  const sameName = await db.securityNewsSource.findUnique({
    where: { name: input.name },
    select: { id: true, registeredAt: true, url: true },
  });
  if (sameName?.registeredAt) return { status: 'name-taken' };
  const sameUrl = await db.securityNewsSource.findFirst({
    where: { url, registeredAt: { not: null } },
    select: { id: true },
  });
  if (sameUrl) return { status: 'url-taken' };

  const row = sameName
    ? await db.securityNewsSource.update({
        where: { id: sameName.id },
        data: {
          ...CLEARED,
          type: 'RSS',
          url,
          isActive: true,
          registeredAt: now,
        },
        select: FEED_SELECT,
      })
    : await db.securityNewsSource.create({
        data: {
          name: input.name,
          type: 'RSS',
          url,
          isActive: true,
          registeredAt: now,
        },
        select: FEED_SELECT,
      });

  await recordAudit(
    db,
    audit,
    'news_feed.create',
    'security_news_source',
    row.id,
    {
      name: row.name,
      url,
      adopted: Boolean(sameName),
      // what the registrant confirmed, and what the feed's owner will see of us
      termsAcknowledged: true,
      userAgent: buildUserAgent(),
      intervalMinutes: RSS_TICK_MS / 60_000,
    }
  );
  return {
    status: 'ok',
    feed: toFeedView(row),
    adopted: Boolean(sameName),
    replacedUrl: sameName?.url && sameName.url !== url ? sameName.url : null,
  };
}

export type UpdateFeedResult =
  { status: 'ok'; feed: NewsFeedView } | { status: 'not-found' | 'name-taken' };

/** Stop / start a feed or rename it (SUPER_ADMIN). The URL cannot be changed: register a new feed instead. */
export async function updateFeed(
  db: Db,
  feedId: string,
  input: { isActive?: boolean | undefined; name?: string | undefined },
  audit: AuditContext
): Promise<UpdateFeedResult> {
  await lockRegistry(db);
  const current = await db.securityNewsSource.findFirst({
    where: { id: feedId, registeredAt: { not: null } },
    select: { id: true, name: true, isActive: true },
  });
  if (!current) return { status: 'not-found' };
  if (input.name !== undefined && input.name !== current.name) {
    const taken = await db.securityNewsSource.findUnique({
      where: { name: input.name },
      select: { id: true },
    });
    if (taken) return { status: 'name-taken' };
  }
  const row = await db.securityNewsSource.update({
    where: { id: current.id },
    data: {
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    },
    select: FEED_SELECT,
  });
  await recordAudit(
    db,
    audit,
    'news_feed.update',
    'security_news_source',
    row.id,
    {
      before: { name: current.name, isActive: current.isActive },
      after: { name: row.name, isActive: row.isActive },
    }
  );
  return { status: 'ok', feed: toFeedView(row) };
}

export type DeleteFeedResult =
  { status: 'ok'; url: string | null } | { status: 'not-found' };

/** Unregister (SUPER_ADMIN): registeredAt = null and isActive = false. The row and its articles stay. */
export async function deleteFeed(
  db: Db,
  feedId: string,
  audit: AuditContext
): Promise<DeleteFeedResult> {
  await lockRegistry(db);
  const current = await db.securityNewsSource.findFirst({
    where: { id: feedId, registeredAt: { not: null } },
    select: { id: true, name: true, url: true },
  });
  if (!current) return { status: 'not-found' };
  await db.securityNewsSource.update({
    where: { id: current.id },
    data: { registeredAt: null, isActive: false },
    select: { id: true },
  });
  await recordAudit(
    db,
    audit,
    'news_feed.delete',
    'security_news_source',
    current.id,
    { name: current.name, url: current.url }
  );
  return { status: 'ok', url: current.url };
}

function toFeedConfig(row: {
  id: string;
  name: string;
  url: string | null;
  lastSuccessAt: Date | null;
}): RSSFeedConfig | null {
  return row.url
    ? {
        name: row.name,
        url: row.url,
        sourceId: row.id,
        lastSuccessAt: row.lastSuccessAt,
      }
    : null;
}

/**
 * The feeds to fetch are the registered, active RSS rows. An empty result means "nothing to fetch" (the caller
 * warns); there is no built-in list to fall back to. A read error propagates (the job fails).
 */
export async function loadRegisteredFeeds(db: Db): Promise<RSSFeedConfig[]> {
  const rows = await db.securityNewsSource.findMany({
    where: { registeredAt: { not: null }, isActive: true, type: 'RSS' },
    select: { id: true, name: true, url: true, lastSuccessAt: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    // the run-time budget assumes at most this many (rss-crawler.ts, WORST_CASE_RUN_MS); one more tells us we cut
    take: MAX_NEWS_FEEDS + 1,
  });
  if (rows.length > MAX_NEWS_FEEDS) {
    logger.warn(
      '[RSSCrawler] more feeds are registered and active than the limit; the rest are not fetched in this run',
      { limit: MAX_NEWS_FEEDS }
    );
    rows.length = MAX_NEWS_FEEDS;
  }
  return rows.flatMap(row => toFeedConfig(row) ?? []);
}

/** One registered, active RSS feed by id (the job that follows a registration). Null when it is not eligible. */
export async function loadRegisteredFeed(
  db: Db,
  feedId: string
): Promise<RSSFeedConfig | null> {
  const row = await db.securityNewsSource.findFirst({
    where: {
      id: feedId,
      registeredAt: { not: null },
      isActive: true,
      type: 'RSS',
    },
    select: { id: true, name: true, url: true, lastSuccessAt: true },
  });
  return row && toFeedConfig(row);
}

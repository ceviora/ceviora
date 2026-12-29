import type { NewsFeedView } from '@/app/lib/news/feeds';
import { call, enc, isObject, JSON_HEADERS } from '../_shared/http';
import type { ApiResult } from './model';

export type { NewsFeedView };

/** The body of GET /api/admin/news-feeds. */
export interface NewsFeedsPayload {
  allowedDomains: string[];
  limit: number;
  crawl: {
    userAgent: string;
    intervalMinutes: number;
    /** CEVIORA_CONTACT_URL is a valid https URL (a registration is refused without it). */
    contactConfigured: boolean;
  };
  feeds: NewsFeedView[];
}

/** Calls to /api/admin/news-feeds (same-origin session cookie). */
export interface NewsFeedsApi {
  listNewsFeeds(signal?: AbortSignal): Promise<ApiResult<NewsFeedsPayload>>;
  /** `termsAcknowledged` is always sent as true: the form does not submit without the confirmation. */
  createNewsFeed(input: {
    name: string;
    url: string;
  }): Promise<ApiResult<NewsFeedView>>;
  updateNewsFeed(
    feedId: string,
    input: { isActive?: boolean; name?: string }
  ): Promise<ApiResult<NewsFeedView>>;
  deleteNewsFeed(feedId: string): Promise<ApiResult<true>>;
}

const strOrNull = (value: unknown): string | null | undefined =>
  typeof value === 'string' ? value : value === null ? null : undefined;

/** A feed as the screen uses it, field by field (a body of another shape is not trusted). */
function parseFeed(value: unknown): NewsFeedView | undefined {
  if (!isObject(value)) return undefined;
  const { id, name, type, isActive, lastItemCount } = value;
  const url = strOrNull(value['url']);
  const registeredAt = strOrNull(value['registeredAt']);
  const lastFetchedAt = strOrNull(value['lastFetchedAt']);
  const lastSuccessAt = strOrNull(value['lastSuccessAt']);
  const lastFetchStatus = strOrNull(value['lastFetchStatus']);
  const lastFetchError = strOrNull(value['lastFetchError']);
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof type !== 'string' ||
    typeof isActive !== 'boolean' ||
    (lastItemCount !== null && typeof lastItemCount !== 'number') ||
    [
      url,
      registeredAt,
      lastFetchedAt,
      lastSuccessAt,
      lastFetchStatus,
      lastFetchError,
    ].includes(undefined)
  )
    return undefined;
  return {
    id: id as string,
    name: name as string,
    url: url as string | null,
    type: type as string,
    isActive: isActive as boolean,
    registeredAt: registeredAt as string | null,
    lastFetchedAt: lastFetchedAt as string | null,
    lastSuccessAt: lastSuccessAt as string | null,
    lastFetchStatus: lastFetchStatus as string | null,
    lastFetchError: lastFetchError as string | null,
    lastItemCount: lastItemCount as number | null,
  };
}

const pickFeed = (body: unknown): NewsFeedView | undefined =>
  isObject(body) ? parseFeed(body['feed']) : undefined;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(v => typeof v === 'string');

export const newsFeedsApi: NewsFeedsApi = {
  listNewsFeeds: signal =>
    call('/api/admin/news-feeds', { signal }, body => {
      if (!isObject(body)) return undefined;
      const { allowedDomains, limit, crawl } = body;
      const feeds = Array.isArray(body['feeds'])
        ? body['feeds'].map(parseFeed)
        : undefined;
      if (
        !feeds ||
        feeds.includes(undefined) ||
        !isStringArray(allowedDomains) ||
        typeof limit !== 'number' ||
        !isObject(crawl) ||
        typeof crawl['userAgent'] !== 'string' ||
        typeof crawl['intervalMinutes'] !== 'number' ||
        typeof crawl['contactConfigured'] !== 'boolean'
      )
        return undefined;
      return {
        allowedDomains,
        limit,
        crawl: {
          userAgent: crawl['userAgent'],
          intervalMinutes: crawl['intervalMinutes'],
          contactConfigured: crawl['contactConfigured'],
        },
        feeds: feeds as NewsFeedView[],
      };
    }),
  createNewsFeed: input =>
    call(
      '/api/admin/news-feeds',
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ ...input, termsAcknowledged: true }),
      },
      pickFeed
    ),
  updateNewsFeed: (feedId, input) =>
    call(
      `/api/admin/news-feeds/${enc(feedId)}`,
      { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(input) },
      pickFeed
    ),
  deleteNewsFeed: feedId =>
    call(`/api/admin/news-feeds/${enc(feedId)}`, { method: 'DELETE' }, body =>
      isObject(body) && body['ok'] === true ? (true as const) : undefined
    ),
};

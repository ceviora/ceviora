/**
 * GET /api/admin/news-feeds    { allowedDomains, limit, crawl, feeds }   (global ADMIN and SUPER_ADMIN)
 * POST /api/admin/news-feeds   { name, url, termsAcknowledged: true }   register a feed (SUPER_ADMIN; 409
 *   CONTACT_URL_REQUIRED while CEVIORA_CONTACT_URL is not a valid https URL)
 *
 * Feeds are security_news_sources rows with `registeredAt` set. The URL must be https, port 443 and on the code's
 * domain allowlist (checkNewsFeedUrl); the same check runs before every fetch. Every write is audited in its
 * transaction. The first fetch is a job for the worker: the API never fetches. A refusal carries a closed reason
 * code, never the host or an address. The keys of a feed in the response are the columns of FEED_SELECT, no others.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { hasRequiredRole } from '@/app/api/_lib/auth/roles';
import { isUniqueViolation } from '@/app/lib/supply-chain/management';
import { canWriteNewsFeeds, conflict } from '@/app/lib/news/api-http';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  parseBody,
  rateLimited,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import { CreateNewsFeedSchema } from '@/app/lib/news/api-schemas';
import { enqueueFeedFetch } from '@/app/lib/news/enqueue';
import {
  MAX_NEWS_FEEDS,
  RSS_TICK_MS,
  newsFeedAllowedDomains,
} from '@/app/lib/news/feed-url';
import {
  buildUserAgent,
  isContactUrlConfigured,
} from '@/app/lib/news/user-agent';
import { createFeed, listRegisteredFeeds } from '@/app/lib/news/feeds';
import { forgetFeedValidators } from '@/app/lib/news/validators';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4096;
const KEY = { keyPath: '/api/admin/news-feeds' };

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!hasRequiredRole(auth.user.role, ['ADMIN'])) return forbidden();
  try {
    return json({
      allowedDomains: [...newsFeedAllowedDomains()],
      limit: MAX_NEWS_FEEDS,
      // what the feed's owner sees of us, and how often (shown where a feed is registered)
      crawl: {
        userAgent: buildUserAgent(),
        // registering needs it (POST answers 409 CONTACT_URL_REQUIRED without)
        contactConfigured: isContactUrlConfigured(),
        intervalMinutes: RSS_TICK_MS / 60_000,
      },
      feeds: await listRegisteredFeeds(prisma),
    });
  } catch (error) {
    return serverError('Listing the news feeds failed', error, auth.user.id);
  }
});

export const POST = rateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!canWriteNewsFeeds(auth.user.role)) return forbidden();
  const input = await parseBody(request, CreateNewsFeedSchema, MAX_BODY_BYTES);
  if (!input) return badRequest();
  // a feed's owner must be able to reach us: no registration without CEVIORA_CONTACT_URL (the seed has the same rule)
  if (!isContactUrlConfigured()) return conflict('CONTACT_URL_REQUIRED');
  try {
    const result = await prisma.$transaction(tx =>
      createFeed(tx, input, auditContext(request, auth.user))
    );
    if (result.status !== 'ok') {
      switch (result.status) {
        case 'url-not-allowed':
          return json(
            {
              error: 'URL not allowed',
              code: 'URL_NOT_ALLOWED',
              reason: result.detail,
            },
            400
          );
        case 'name-taken':
          return conflict('NAME_TAKEN');
        case 'url-taken':
          return conflict('URL_TAKEN');
        case 'limit':
          return conflict('LIMIT_REACHED');
      }
    }
    // after the commit: neither may fail the registration
    await forgetFeedValidators(result.replacedUrl);
    // a new row may reuse a URL whose validators outlived an earlier registration
    await forgetFeedValidators(result.feed.url);
    await enqueueFeedFetch(result.feed.id);
    return json({ feed: result.feed }, 201);
  } catch (error) {
    if (isUniqueViolation(error)) return conflict('NAME_TAKEN');
    return serverError('Registering a news feed failed', error, auth.user.id);
  }
}, KEY);

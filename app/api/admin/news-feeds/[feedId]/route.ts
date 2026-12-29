/**
 * PATCH /api/admin/news-feeds/{feedId}    { isActive?, name? }   stop / start / rename (SUPER_ADMIN). The URL cannot change.
 * DELETE /api/admin/news-feeds/{feedId}   unregister (SUPER_ADMIN): registeredAt = null, isActive = false.
 *
 * DELETE keeps the row: security_news.source is ON DELETE CASCADE, so deleting the source would delete its articles.
 * The feed's stored ETag / Last-Modified are dropped. Every write is audited in its transaction.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { isUniqueViolation } from '@/app/lib/supply-chain/management';
import { canWriteNewsFeeds, conflict } from '@/app/lib/news/api-http';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import { FeedIdSchema, UpdateNewsFeedSchema } from '@/app/lib/news/api-schemas';
import { deleteFeed, updateFeed } from '@/app/lib/news/feeds';
import { forgetFeedValidators } from '@/app/lib/news/validators';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 1024;
const KEY = { keyPath: '/api/admin/news-feeds/[feedId]' };

type Context = { params: Promise<{ feedId: string }> };

export const PATCH = rateLimited(
  async (request: NextRequest, context: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    if (!canWriteNewsFeeds(auth.user.role)) return forbidden();
    const id = FeedIdSchema.safeParse((await context.params).feedId);
    if (!id.success) return notFound();
    const input = await parseBody(
      request,
      UpdateNewsFeedSchema,
      MAX_BODY_BYTES
    );
    if (!input) return badRequest();
    try {
      const result = await prisma.$transaction(tx =>
        updateFeed(tx, id.data, input, auditContext(request, auth.user))
      );
      if (result.status === 'ok') return json({ feed: result.feed });
      return result.status === 'not-found'
        ? notFound()
        : conflict('NAME_TAKEN');
    } catch (error) {
      if (isUniqueViolation(error)) return conflict('NAME_TAKEN');
      return serverError('Updating a news feed failed', error, auth.user.id);
    }
  },
  KEY
);

export const DELETE = rateLimited(
  async (request: NextRequest, context: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    if (!canWriteNewsFeeds(auth.user.role)) return forbidden();
    const id = FeedIdSchema.safeParse((await context.params).feedId);
    if (!id.success) return notFound();
    try {
      const result = await prisma.$transaction(tx =>
        deleteFeed(tx, id.data, auditContext(request, auth.user))
      );
      if (result.status !== 'ok') return notFound();
      // after the commit; a Redis failure is logged by the store and must not fail the unregistration
      await forgetFeedValidators(result.url);
      return json({ ok: true });
    } catch (error) {
      return serverError(
        'Unregistering a news feed failed',
        error,
        auth.user.id
      );
    }
  },
  KEY
);

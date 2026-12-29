/**
 * GET /api/notifications?limit=&unreadOnly=&cursor=   the signed-in user's persisted notifications (PTL-8')
 *
 * User session only (a project token is not a JWT and fails with 401). The list is the user's own: the userId comes
 * from the session and nothing in the request names another user. The cursor is `(createdAt, id)`, issued by this
 * route. Items carry the allowed keys only (never `metadata`).
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { prisma } from '@/app/lib/prisma';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  decodeCursor,
  listNotifications,
} from '@/app/lib/notifications/user-notification-queries';
import {
  badRequest,
  json,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

const QuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE),
  unreadOnly: z.enum(['true', 'false']).default('false'),
  cursor: z.string().min(1).max(200).optional(),
});

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await requireRequestUser(request);
  if (auth.response) return auth.response;

  const params = request.nextUrl.searchParams;
  const parsed = QuerySchema.safeParse({
    limit: params.get('limit') ?? undefined,
    unreadOnly: params.get('unreadOnly') ?? undefined,
    cursor: params.get('cursor') ?? undefined,
  });
  if (!parsed.success) return badRequest();
  const after = parsed.data.cursor ? decodeCursor(parsed.data.cursor) : null;
  if (parsed.data.cursor && !after) return badRequest();

  try {
    const page = await listNotifications(prisma, auth.user.id, {
      limit: parsed.data.limit,
      unreadOnly: parsed.data.unreadOnly === 'true',
      after,
    });
    return json(page);
  } catch (error) {
    return serverError('Listing notifications failed', error, auth.user.id);
  }
});

/**
 * POST /api/notifications/read-all   body { before }   mark the signed-in user's unread notifications read (PTL-8')
 *
 * `before` is the newest `createdAt` the screen showed: only notifications created up to it are marked, so one that
 * arrived while the list was open stays unread. It is a time, not an id, and it never widens the rows to someone
 * else's: the statement still starts from the session's userId.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { prisma } from '@/app/lib/prisma';
import { markAllRead } from '@/app/lib/notifications/user-notification-queries';
import {
  badRequest,
  json,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

const BodySchema = z.strictObject({ before: z.iso.datetime() });

export const POST = rateLimited(async (request: NextRequest) => {
  const auth = await requireRequestUser(request);
  if (auth.response) return auth.response;
  const input = await parseBody(request, BodySchema);
  if (!input) return badRequest();
  try {
    return json({
      updated: await markAllRead(prisma, auth.user.id, new Date(input.before)),
    });
  } catch (error) {
    return serverError(
      'Marking notifications read failed',
      error,
      auth.user.id
    );
  }
});

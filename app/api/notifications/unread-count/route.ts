/** GET /api/notifications/unread-count   the number of unread notifications of the signed-in user (PTL-8'). */
import type { NextRequest } from 'next/server';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { prisma } from '@/app/lib/prisma';
import { countUnread } from '@/app/lib/notifications/user-notification-queries';
import {
  json,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await requireRequestUser(request);
  if (auth.response) return auth.response;
  try {
    return json({ count: await countUnread(prisma, auth.user.id) });
  } catch (error) {
    return serverError('Counting notifications failed', error, auth.user.id);
  }
});

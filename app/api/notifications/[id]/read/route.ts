/**
 * PATCH /api/notifications/[id]/read   mark one of the signed-in user's notifications read (PTL-8', SEC-4)
 *
 * The row is addressed by `{ id, userId }` with the userId of the session, in the UPDATE itself: another user's id and
 * an unknown id answer the same 404 and nothing of the other row changes. Reading again is a 200 and keeps readAt.
 */
import type { NextRequest } from 'next/server';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { prisma } from '@/app/lib/prisma';
import { markRead } from '@/app/lib/notifications/user-notification-queries';
import {
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const PATCH = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await requireRequestUser(request);
    if (auth.response) return auth.response;
    const { id } = await params;
    if (id.length === 0 || id.length > 64) return notFound();
    try {
      const result = await markRead(prisma, auth.user.id, id);
      return result === 'missing' ? notFound() : json({ ok: true });
    } catch (error) {
      return serverError(
        'Marking a notification read failed',
        error,
        auth.user.id
      );
    }
  },
  // The counter is keyed by the template: a client that changes the id must not get a counter of its own each time
  { keyPath: '/api/notifications/:id/read' }
);

/**
 * GET /api/supply-chain/projects/[id]/history  the dependency responses of a project that are over: the resolved
 * findings, one item per version and closing time (ADR-0023 section 5, "History")
 *
 * Query: `cursor` (the `nextCursor` of the previous page; a bad value is 400). A page is 50 items; there is no total.
 * Any active member of the project's team may read it (VIEWER too). A project that does not exist, is deleted, or that
 * the user may not see answers the same 404. Who confirmed a response is shown by name only: no email, no user id.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  HistoryQuerySchema,
  listFindingHistory,
} from '@/app/lib/supply-chain/finding-history';
import {
  authenticate,
  badRequest,
  json,
  notFound,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = readRateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await params;
    const sp = request.nextUrl.searchParams;
    const query = HistoryQuerySchema.safeParse(
      Object.fromEntries(
        ['cursor'].filter(k => sp.has(k)).map(k => [k, sp.get(k)])
      )
    );
    if (!query.success) return badRequest();
    try {
      const history = await listFindingHistory(
        prisma,
        auth.user.id,
        id,
        query.data.cursor
      );
      return history ? json(history) : notFound();
    } catch (error) {
      return serverError(
        'Reading the history of a project failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/supply-chain/projects/[id]/history' }
);

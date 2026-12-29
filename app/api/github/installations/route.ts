/**
 * GET /api/github/installations[?teamId=]  the GitHub connections (and their repositories) of the teams the user belongs to
 *
 * Any active team member may read. GitHub's ids are strings in the answer.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  authenticate,
  badRequest,
  json,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import { ListQuerySchema, listConnections } from '@/app/lib/github/connections';

export const dynamic = 'force-dynamic';

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const query = ListQuerySchema.safeParse({
    teamId: request.nextUrl.searchParams.get('teamId') ?? undefined,
  });
  if (!query.success) return badRequest();
  try {
    return json({
      installations: await listConnections(
        prisma,
        auth.user.id,
        query.data.teamId
      ),
    });
  } catch (error) {
    return serverError(
      'Listing GitHub connections failed',
      error,
      auth.user.id
    );
  }
});

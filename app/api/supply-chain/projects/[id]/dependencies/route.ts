/**
 * GET /api/supply-chain/projects/[id]/dependencies  the packages of the project that are checked: those of the lockfile
 * that was read last (ADR-0023 section 5, "Checked dependencies")
 *
 * Query: `relation` (`direct`, `transitive` or `unknown`: only those, for the first page) and `cursor` (the `nextCursor` of
 * the previous page, which keeps its relation); a bad value is 400. The first page is 50 items, the next ones 200. Any
 * active member of the project's team may read it (VIEWER too). A project that does not exist, is deleted, or that the
 * user may not see answers the same 404.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  DependencyQuerySchema,
  listProjectDependencies,
} from '@/app/lib/supply-chain/project-dependencies';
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
    const query = DependencyQuerySchema.safeParse(
      Object.fromEntries(
        ['cursor', 'relation'].filter(k => sp.has(k)).map(k => [k, sp.get(k)])
      )
    );
    if (!query.success) return badRequest();
    try {
      const page = await listProjectDependencies(
        prisma,
        auth.user.id,
        id,
        query.data.cursor,
        undefined,
        query.data.cursor ? undefined : query.data.relation
      );
      return page ? json(page) : notFound();
    } catch (error) {
      return serverError(
        'Reading the dependencies of a project failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/supply-chain/projects/[id]/dependencies' }
);

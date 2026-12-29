/**
 * GET /api/supply-chain/projects/[id]     an active member of the team
 * DELETE /api/supply-chain/projects/[id]  OWNER / ADMIN: soft delete, every token of the project is revoked
 *
 * A project that does not exist and a project the user may not see answer the same 404.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  authorizeProject,
  deleteProject,
} from '@/app/lib/supply-chain/management';
import { readProjectCoverage } from '@/app/lib/supply-chain/coverage-read';
import {
  auditContext,
  authenticate,
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { id } = await params;
  try {
    const found = await authorizeProject(prisma, auth.user.id, id, false);
    if (!found) return notFound();
    const coverage = await readProjectCoverage(prisma, [found.project.id]);
    return json({
      project: {
        ...found.project,
        coverage: coverage.get(found.project.id),
      },
      role: found.role,
    });
  } catch (error) {
    return serverError(
      'Reading a supply-chain project failed',
      error,
      auth.user.id
    );
  }
}

export const DELETE = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await params;
    try {
      const deleted = await prisma.$transaction(tx =>
        deleteProject(
          tx,
          auth.user.id,
          id,
          auditContext(request, auth.user),
          new Date()
        )
      );
      return deleted ? json({ deleted: true }) : notFound();
    } catch (error) {
      return serverError(
        'Deleting a supply-chain project failed',
        error,
        auth.user.id
      );
    }
  },
  // The counter is keyed by the template: a client that changes the id must not get a counter of its own each time
  { keyPath: '/api/supply-chain/projects/:id' }
);

/**
 * GET /api/supply-chain/projects   the projects of the teams the user belongs to
 * POST /api/supply-chain/projects  create a project (team OWNER / ADMIN)
 *
 * User session only (ADR-0023 §4): a project token is not accepted here.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  CreateProjectSchema,
  createProject,
  isUniqueViolation,
  listProjects,
} from '@/app/lib/supply-chain/management';
import {
  auditContext,
  authenticate,
  badRequest,
  json,
  notFound,
  parseBody,
  rateLimited,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

// (a counter of its own: the counters are per path, and reading the list must not use up the creations of POST)
export const GET = readRateLimited(
  async (request: NextRequest) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    try {
      return json({ projects: await listProjects(prisma, auth.user.id) });
    } catch (error) {
      return serverError(
        'Listing supply-chain projects failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/supply-chain/projects#list' }
);

export const POST = rateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const input = await parseBody(request, CreateProjectSchema);
  if (!input) return badRequest();
  try {
    const result = await prisma.$transaction(tx =>
      createProject(tx, auth.user.id, input, auditContext(request, auth.user))
    );
    if (result.ok === true) return json({ project: result.project }, 201);
    return notFound();
  } catch (error) {
    // The unique index of (teamId, slug) is the check for a taken slug
    if (isUniqueViolation(error))
      return json({ error: 'Slug already in use', code: 'SLUG_TAKEN' }, 409);
    return serverError(
      'Creating a supply-chain project failed',
      error,
      auth.user.id
    );
  }
});

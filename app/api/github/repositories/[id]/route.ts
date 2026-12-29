/**
 * PATCH /api/github/repositories/:id  { enabled }  turn a repository on or off (team OWNER / ADMIN)
 *
 * User session only; a cookie is accepted for a same-origin request only. "No such repository" and "not allowed" are
 * the same 404; a member without OWNER / ADMIN gets 403.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  auditContext,
  installationRemoved,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import {
  SetEnabledSchema,
  setRepositoryEnabled,
} from '@/app/lib/github/connections';

export const dynamic = 'force-dynamic';

export const PATCH = rateLimited(
  async (
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await context.params;
    const input = await parseBody(request, SetEnabledSchema);
    if (!input) return badRequest();
    try {
      const result = await setRepositoryEnabled(
        prisma,
        auth.user.id,
        id,
        input.enabled,
        auditContext(request, auth.user),
        new Date()
      );
      if (result.ok === true)
        return json({ repository: { id, enabled: result.enabled } });
      if (result.reason === 'removed') return installationRemoved();
      if (result.reason === 'project-deleted')
        return json(
          { error: 'Project was deleted', code: 'PROJECT_DELETED' },
          409
        );
      if (result.reason === 'forbidden') return forbidden();
      return notFound();
    } catch (error) {
      return serverError(
        'Updating a GitHub repository failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/github/repositories/:id' }
);

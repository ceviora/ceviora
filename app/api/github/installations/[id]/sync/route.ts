/**
 * POST /api/github/installations/:id/sync  ask the worker to list the installation's repositories again (team OWNER /
 * ADMIN; ADR-0026 section 3). For a repository added on GitHub whose webhook did not arrive.
 *
 * User session only; a cookie is accepted for a same-origin request only. No body. "No such installation" and "not a
 * member" are the same 404; a member without OWNER / ADMIN gets 403; a removed installation is 409
 * `INSTALLATION_REMOVED`; 409 `SYNC_STOPPED` while the repository sync is stopped in this environment (nothing is
 * written). 202 when the mark is set or was set already (`requested` tells which); the worker lists the
 * repositories within about a minute.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  auditContext,
  installationRemoved,
  authenticate,
  forbidden,
  json,
  notFound,
  rateLimited,
  serverError,
  syncStopped,
} from '@/app/lib/supply-chain/management-http';
import { requestRepositoryList } from '@/app/lib/github/connections';
import { githubListRequests } from '@/app/lib/supply-chain/metrics';

export const dynamic = 'force-dynamic';

export const POST = rateLimited(
  async (
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await context.params;
    try {
      const result = await requestRepositoryList(
        prisma,
        auth.user.id,
        id,
        auditContext(request, auth.user),
        new Date()
      );
      if (result.ok === true) {
        githubListRequests.inc({
          outcome: result.requested ? 'requested' : 'already',
        });
        return json(
          {
            installation: { id, repositoriesSyncPending: true },
            requested: result.requested,
          },
          202
        );
      }
      if (result.reason === 'removed') return installationRemoved();
      if (result.reason === 'stopped') {
        githubListRequests.inc({ outcome: 'stopped' });
        return syncStopped();
      }
      if (result.reason === 'forbidden') return forbidden();
      return notFound();
    } catch (error) {
      return serverError(
        'Requesting the repository list of a GitHub installation failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/github/installations/:id/sync' }
);

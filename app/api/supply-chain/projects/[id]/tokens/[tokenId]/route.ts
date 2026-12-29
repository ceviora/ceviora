/**
 * DELETE /api/supply-chain/projects/[id]/tokens/[tokenId]  OWNER / ADMIN: revoke (idempotent)
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { revokeToken } from '@/app/lib/supply-chain/management';
import {
  auditContext,
  authenticate,
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; tokenId: string }> };

export const DELETE = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id, tokenId } = await params;
    try {
      const result = await prisma.$transaction(tx =>
        revokeToken(
          tx,
          auth.user.id,
          id,
          tokenId,
          auditContext(request, auth.user),
          new Date()
        )
      );
      return result
        ? json({ revoked: true, revokedAt: result.revokedAt })
        : notFound();
    } catch (error) {
      return serverError(
        'Revoking a project token failed',
        error,
        auth.user.id
      );
    }
  },
  // The counter is keyed by the template: a client that changes the id must not get a counter of its own each time
  { keyPath: '/api/supply-chain/projects/:id/tokens/:tokenId' }
);

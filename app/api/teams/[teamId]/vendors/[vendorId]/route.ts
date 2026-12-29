/**
 * DELETE /api/teams/[teamId]/vendors/[vendorId]  remove a vendor from the inventory (team OWNER / ADMIN; soft delete)
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import { removeTeamVendor } from '@/app/lib/vendors/service';
import {
  auditContext,
  authenticate,
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; vendorId: string }> };

export const DELETE = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId, vendorId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    if (!IdSchema.safeParse(vendorId).success) return notFound();
    try {
      const result = await prisma.$transaction(tx =>
        removeTeamVendor(
          tx,
          auth.user.id,
          teamId,
          vendorId,
          auditContext(request, auth.user),
          new Date()
        )
      );
      return result === 'ok' ? json({ removed: true }) : notFound();
    } catch (error) {
      return serverError('Removing a team vendor failed', error, auth.user.id);
    }
  },
  { keyPath: '/api/teams/[teamId]/vendors/[vendorId]' }
);

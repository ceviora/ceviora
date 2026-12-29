/**
 * PATCH /api/teams/[teamId]/vendor-incidents/[noticeId]/acknowledge  mark a notice as acknowledged (active members)
 *
 * The update is `updateMany({ where: { id, teamId } })`: the notice of another team matches nothing and is a 404, the
 * same as a missing one (SEC-8). The acknowledger is the caller, who must be an active member of the team.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import { acknowledgeNotice } from '@/app/lib/vendors/service';
import {
  auditContext,
  authenticate,
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; noticeId: string }> };

export const PATCH = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId, noticeId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    if (!IdSchema.safeParse(noticeId).success) return notFound();
    try {
      const result = await prisma.$transaction(tx =>
        acknowledgeNotice(
          tx,
          auth.user.id,
          teamId,
          noticeId,
          auditContext(request, auth.user),
          new Date()
        )
      );
      return result === 'ok' ? json({ acknowledged: true }) : notFound();
    } catch (error) {
      return serverError('Acknowledging a notice failed', error, auth.user.id);
    }
  },
  { keyPath: '/api/teams/[teamId]/vendor-incidents/[noticeId]/acknowledge' }
);

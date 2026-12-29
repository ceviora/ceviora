/**
 * GET /api/teams/[teamId]/vendor-incidents  incidents of the team's vendors with the team's notice (active members)
 * GET /api/teams/[teamId]/vendor-incidents?state=open  only the team's notices nobody acknowledged, whatever their age
 *   (the inbox), with `truncated`
 *
 * `watchOff: true` when breaches are not looked for at every vendor of the team (the job is off, or a source is missing
 * or was not read: `vendorWatchState`), with
 * `noVendors: true` for a team without vendors.
 *
 * User session only. A caller who is not an active member gets the same 404 as for a team that does not exist.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import {
  listTeamIncidents,
  listTeamOpenIncidents,
  vendorWatchState,
} from '@/app/lib/vendors/service';
import {
  authenticate,
  badRequest,
  json,
  notFound,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

export const GET = readRateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    const state = request.nextUrl.searchParams.get('state');
    if (state !== null && state !== 'open') return badRequest();
    try {
      if (state === 'open') {
        const open = await listTeamOpenIncidents(prisma, auth.user.id, teamId);
        return open
          ? json({ ...open, ...(await vendorWatchState(prisma, teamId)) })
          : notFound();
      }
      const page = await listTeamIncidents(prisma, auth.user.id, teamId);
      return page
        ? json({ ...page, ...(await vendorWatchState(prisma, teamId)) })
        : notFound();
    } catch (error) {
      return serverError(
        'Listing vendor incidents failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/teams/[teamId]/vendor-incidents' }
);

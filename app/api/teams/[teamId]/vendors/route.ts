/**
 * GET /api/teams/[teamId]/vendors   the team's vendor inventory (active members)
 * POST /api/teams/[teamId]/vendors  { vendorId }: add a vendor (team OWNER / ADMIN); adding a removed one restores it
 *   { vendorIds }: add up to 100 at once, all or none; answers `count`, how many were not in the inventory yet
 *
 * User session only. A caller who is not an active member, or who may not manage the team, gets the same 404 as for a
 * team that does not exist.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import { AddTeamVendorsBodySchema } from '@/app/lib/vendors/api-schemas';
import {
  addTeamVendor,
  addTeamVendors,
  listTeamVendors,
} from '@/app/lib/vendors/service';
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

type Context = { params: Promise<{ teamId: string }> };

const KEY = { keyPath: '/api/teams/[teamId]/vendors' };

export const GET = readRateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    try {
      const result = await listTeamVendors(prisma, auth.user.id, teamId);
      return result
        ? json({ role: result.role, vendors: result.vendors })
        : notFound();
    } catch (error) {
      return serverError('Listing team vendors failed', error, auth.user.id);
    }
  },
  KEY
);

export const POST = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    const input = await parseBody(request, AddTeamVendorsBodySchema);
    if (!input) return badRequest();
    try {
      const context = auditContext(request, auth.user);
      if ('vendorIds' in input) {
        const count = await prisma.$transaction(tx =>
          addTeamVendors(tx, auth.user.id, teamId, input.vendorIds, context)
        );
        return count === 'not-found'
          ? notFound()
          : json({ added: true, count }, 201);
      }
      const result = await prisma.$transaction(tx =>
        addTeamVendor(tx, auth.user.id, teamId, input.vendorId, context)
      );
      return result === 'ok' ? json({ added: true }, 201) : notFound();
    } catch (error) {
      return serverError('Adding a team vendor failed', error, auth.user.id);
    }
  },
  KEY
);

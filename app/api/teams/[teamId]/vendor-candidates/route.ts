/**
 * GET /api/teams/[teamId]/vendor-candidates   the vendors the team's repositories suggest (active members)
 * POST /api/teams/[teamId]/vendor-candidates  { vendorId, seenEvidenceAt }: dismiss a candidate (team OWNER / ADMIN)
 *
 * "Add" is the inventory API (POST /api/teams/[teamId]/vendors), which has the same authorization; a candidate is
 * never added by itself (ADR-0028 section 5). A caller who is not an active member gets the same 404 as for a team
 * that does not exist; a member without OWNER / ADMIN gets 403 on POST. `seenEvidenceAt` later than the newest hint is
 * 400 (it would hide hints nobody has seen). While the flag is off GET answers `enabled: false` and POST is 409.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import {
  DismissCandidateSchema,
  dismissVendorCandidate,
  listVendorCandidates,
} from '@/app/lib/github/vendor-candidates';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  readRateLimited,
  serverError,
  workflowScanStopped,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string }> };

const KEY = { keyPath: '/api/teams/[teamId]/vendor-candidates' };

export const GET = readRateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    try {
      const result = await listVendorCandidates(prisma, auth.user.id, teamId);
      return result ? json(result) : notFound();
    } catch (error) {
      return serverError(
        'Listing vendor candidates failed',
        error,
        auth.user.id
      );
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
    const input = await parseBody(request, DismissCandidateSchema);
    if (!input) return badRequest();
    try {
      const result = await prisma.$transaction(tx =>
        dismissVendorCandidate(
          tx,
          auth.user.id,
          teamId,
          input,
          auditContext(request, auth.user),
          new Date()
        )
      );
      if (result === 'ok') return json({ dismissed: true });
      if (result === 'forbidden') return forbidden();
      if (result === 'invalid') return badRequest();
      if (result === 'flag-off') return workflowScanStopped();
      return notFound();
    } catch (error) {
      return serverError(
        'Dismissing a vendor candidate failed',
        error,
        auth.user.id
      );
    }
  },
  KEY
);

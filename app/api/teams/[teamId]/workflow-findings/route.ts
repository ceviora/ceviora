/**
 * GET /api/teams/[teamId]/workflow-findings  the workflow findings of the team's projects that the inbox shows: high
 * and critical, open, found after the install (`baseline = false`) (ADR-0028 section 5).
 *
 * User session only. A caller who is not an active member gets the same 404 as for a team that does not exist. While
 * the flag is off the answer is `enabled: false` with no finding. Nothing here is sent by Email, Slack or Socket.IO.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import { listTeamWorkflowFindings } from '@/app/lib/github/workflow-findings';
import {
  authenticate,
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
    try {
      const result = await listTeamWorkflowFindings(
        prisma,
        auth.user.id,
        teamId
      );
      return result ? json(result) : notFound();
    } catch (error) {
      return serverError(
        'Listing team workflow findings failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/teams/[teamId]/workflow-findings' }
);

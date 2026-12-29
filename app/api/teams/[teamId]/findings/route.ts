/**
 * GET /api/teams/[teamId]/findings  open findings (compromised or vulnerable dependency versions) of the team's
 * projects, for the inbox (ADR-0023 pillar 1).
 *
 * Query: `limit` (1..200, default 200), `cursor` (the `nextCursor` of the previous page), `projectId` (a project of the
 * team). A bad value is 400; a `projectId` that is not a live project of the team is 404.
 *
 * `noticesOff: true` when no notice of a new finding is sent in this environment (the switch or its
 * start time is not set, or `SUPPLY_CHAIN_NOTIFY_QUEUE` is off).
 *
 * User session only. A caller who is not an active member gets the same 404 as for a team that does not exist.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { findingNoticesSent } from '@/app/lib/supply-chain/notify-queue';
import { recordInboxFirstView } from '@/app/lib/github/inbox-milestone';
import { IdSchema } from '@/app/lib/supply-chain/management';
import {
  FindingsQuerySchema,
  countTeamFindings,
  listTeamFindings,
} from '@/app/lib/supply-chain/team-findings';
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
    const sp = request.nextUrl.searchParams;
    const query = FindingsQuerySchema.safeParse(
      Object.fromEntries(
        ['limit', 'cursor', 'projectId']
          .filter(k => sp.has(k))
          .map(k => [k, sp.get(k)])
      )
    );
    if (!query.success) return badRequest();
    try {
      const result = await listTeamFindings(
        prisma,
        auth.user.id,
        teamId,
        query.data
      );
      if (!result || result === 'project-not-found') return notFound();
      await recordInboxFirstView(prisma, {
        userId: auth.user.id,
        teamId,
        // The milestone counts the whole team: a request narrowed to one project (the project screen) counts it apart
        counts: query.data.projectId
          ? () => countTeamFindings(prisma, teamId)
          : result.counts,
      });
      return json({
        ...result,
        ...(findingNoticesSent() ? {} : { noticesOff: true }),
      });
    } catch (error) {
      return serverError('Listing team findings failed', error, auth.user.id);
    }
  },
  { keyPath: '/api/teams/[teamId]/findings' }
);

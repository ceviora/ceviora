/**
 * PATCH /api/teams/[teamId]/findings/[findingId]/acknowledge  mark a malicious finding as acknowledged (the secrets of
 * the environments that installed the version were revoked). Active members of the team.
 *
 * The unit is the version of the project: the request for any finding id of the version acknowledges every resolved,
 * unacknowledged malicious row of it in one UPDATE. If the version still has a malicious, not withdrawn row in a
 * lockfile (not resolved) the answer is a 409 STILL_INSTALLED and nothing changes. The team and the project being live
 * are in the update's condition and in the reads: a finding of another team's (or a deleted) project matches nothing
 * and is a 404, the same as a missing one. A vulnerable finding is not acknowledged by hand (it closes when the version
 * changes): 404. The project's finding lock is taken first. One request leaves one audit_logs row, in the same
 * transaction.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { IdSchema } from '@/app/lib/supply-chain/management';
import { PROJECT_TX_TIMEOUT_MS } from '@/app/lib/supply-chain/findings';
import { acknowledgeFinding } from '@/app/lib/supply-chain/team-findings';
import {
  auditContext,
  authenticate,
  json,
  notFound,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ teamId: string; findingId: string }> };

export const PATCH = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { teamId, findingId } = await params;
    if (!IdSchema.safeParse(teamId).success) return notFound();
    if (!IdSchema.safeParse(findingId).success) return notFound();
    try {
      // The transaction waits for the project's finding lock, which another writer (a CI check, a re-match) may hold
      // for a while: the same transaction timeout as `withProjectLock` (60 s), not Prisma's default 5 s. A wait longer
      // than the API's lock_timeout (10 s) ends as 55P03, which `serverError` answers as 503 with Retry-After.
      const result = await prisma.$transaction(
        tx =>
          acknowledgeFinding(
            tx,
            auth.user.id,
            teamId,
            findingId,
            auditContext(request, auth.user),
            new Date()
          ),
        { timeout: PROJECT_TX_TIMEOUT_MS }
      );
      if (result === 'still-installed')
        // Remove the version first: an acknowledgement while it is installed would not cover later installs
        return json({ error: 'Conflict', code: 'STILL_INSTALLED' }, 409);
      return result === 'ok' ? json({ acknowledged: true }) : notFound();
    } catch (error) {
      return serverError('Acknowledging a finding failed', error, auth.user.id);
    }
  },
  { keyPath: '/api/teams/[teamId]/findings/[findingId]/acknowledge' }
);

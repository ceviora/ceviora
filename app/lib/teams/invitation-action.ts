import { NextRequest, NextResponse } from 'next/server';
import { getClientIp } from '@/lib/client-ip';
import { logger } from '@/app/lib/monitoring/logger';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';
import { prisma } from '@/app/lib/prisma';
import { isManagerRole } from '@/app/lib/supply-chain/management';
import {
  INVITATION_CANCEL_NOT_PENDING,
  INVITATION_DUPLICATE_PENDING,
  INVITATION_RESEND_IN_PROGRESS,
  INVITATION_RESEND_TOO_SOON,
  type InvitationScope,
  INVITATION_FORBIDDEN,
  INVITATION_NOT_FOUND,
  INVITATION_NOT_PENDING,
  INVITATION_RESEND_NOT_PENDING,
} from '@/app/lib/services/team-invitation';
import {
  INVITATION_MAIL_FAILED,
  INVITATION_MAIL_NOT_CONFIGURED,
} from '@/app/lib/teams/invite-errors';

/**
 * The part the cancel and the resend routes of an invitation share. A caller who does not manage the team is refused
 * (403) before the invitation is read, so that the answer does not tell whether an invitation id exists.
 */
export async function mayManageInvitationsOf(
  teamId: string,
  user: { id: string; role: string }
): Promise<boolean> {
  if (user.role === 'SUPER_ADMIN') return true;
  const membership = await prisma.teamMember.findFirst({
    where: { teamId, userId: user.id, leftAt: null },
    select: { role: true },
  });
  return !!membership && isManagerRole(membership.role);
}

/** What a refusal of the service becomes on the wire; anything else says nothing of its inside. */
export function invitationActionRefusal(
  result: { error?: string; retryAfterSeconds?: number },
  failure: string
): NextResponse {
  const { error } = result;
  switch (error) {
    case INVITATION_NOT_FOUND:
      return NextResponse.json({ error }, { status: 404 });
    case INVITATION_FORBIDDEN:
      return NextResponse.json({ error }, { status: 403 });
    case INVITATION_RESEND_TOO_SOON:
      return NextResponse.json(
        { error },
        {
          status: 429,
          headers: { 'Retry-After': String(result.retryAfterSeconds ?? 300) },
        }
      );
    case INVITATION_CANCEL_NOT_PENDING:
    case INVITATION_RESEND_NOT_PENDING:
    case INVITATION_NOT_PENDING:
    case INVITATION_DUPLICATE_PENDING:
    case INVITATION_RESEND_IN_PROGRESS:
      return NextResponse.json({ error }, { status: 409 });
    case INVITATION_MAIL_FAILED:
      return NextResponse.json(
        { error, code: 'INVITATION_MAIL_FAILED' },
        { status: 503 }
      );
    case INVITATION_MAIL_NOT_CONFIGURED:
      return NextResponse.json(
        { error, code: 'INVITATION_MAIL_NOT_CONFIGURED' },
        { status: 503 }
      );
    default:
      return NextResponse.json({ error: failure }, { status: 500 });
  }
}

/**
 * The handler the cancel and the resend routes share (each route wraps it in `createProtectedHandler` itself, so the
 * guard stays visible in the route file): a caller who does not manage the team is refused (403) before the invitation
 * is read, then `run` does the work with the route's team and the caller's role and address.
 */
export function invitationActionHandler(spec: {
  /** The text of the 403 for a caller who does not manage the team */
  forbidden: string;
  /** The text of the 500 */
  failure: string;
  /** The text of the 200 */
  done: string;
  run: (
    invitationId: string,
    userId: string,
    scope: InvitationScope
  ) => Promise<{
    success: boolean;
    error?: string;
    retryAfterSeconds?: number;
  }>;
}) {
  return async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string; invitationId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId, invitationId } = await params;

    try {
      if (!(await mayManageInvitationsOf(teamId, user))) {
        return NextResponse.json({ error: spec.forbidden }, { status: 403 });
      }

      const result = await spec.run(invitationId, user.id, {
        teamId,
        globalRole: user.role,
        ipAddress: getClientIp(req),
      });
      if (!result.success) return invitationActionRefusal(result, spec.failure);
      return NextResponse.json({ message: spec.done });
    } catch (error) {
      logger.error(`${spec.failure}:`, error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json({ error: spec.failure }, { status: 500 });
    }
  };
}

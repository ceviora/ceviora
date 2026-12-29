import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { AuditService } from '@/app/lib/services/audit';
import { listPendingInvitationsFor } from '@/app/lib/teams/invitations-read';
import { TeamInvitationService } from '@/app/lib/services/team-invitation';
import { z } from 'zod';
import { readTeamJsonBody } from '@/app/lib/teams/read-team-body';
import { getClientIp } from '@/lib/client-ip';
import { mayInvite } from '@/app/lib/teams/may-invite';
import { INVITE_LIMITS } from '@/app/lib/teams/invite-limits';
import { withUnifiedRateLimit } from '@/app/api/_lib/middleware/unified-rate-limiter';
import { logger } from '@/app/lib/monitoring/logger';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';
import {
  INVITATION_CREATE_FAILED,
  INVITATION_MAIL_FAILED,
  INVITATION_MAIL_NOT_CONFIGURED,
  TEAM_NOT_FOUND,
  inviteMemberSchema,
} from '@/app/lib/teams/invite-schema';

const updateMemberSchema = z.object({
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
});

/** The answer for an invitation that was not created: the mail problems are the server's (503, with a code), an address with no account is the caller's (400), and the rest of the service's failures say nothing of their inside. */
function inviteRefusal(error: string | undefined): NextResponse {
  if (error === TEAM_NOT_FOUND)
    return NextResponse.json({ error }, { status: 404 });
  if (error === INVITATION_MAIL_FAILED)
    return NextResponse.json(
      { error, code: 'INVITATION_MAIL_FAILED' },
      { status: 503 }
    );
  if (error === INVITATION_MAIL_NOT_CONFIGURED)
    return NextResponse.json(
      { error, code: 'INVITATION_MAIL_NOT_CONFIGURED' },
      { status: 503 }
    );
  if (error === INVITATION_CREATE_FAILED)
    return NextResponse.json(
      { error: 'Failed to invite member' },
      { status: 500 }
    );
  return NextResponse.json({ error }, { status: 400 });
}

/**
 * GET /api/teams/[teamId]/members - List team members
 */
export const GET = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId } = await params;

    try {
      // Verify user is a team member
      const membership = await prisma.teamMember.findFirst({
        where: {
          teamId,
          userId: user.id,
          leftAt: null,
        },
      });

      if (!membership && user.role !== 'SUPER_ADMIN') {
        return NextResponse.json(
          { error: 'Not authorized to view team members' },
          { status: 403 }
        );
      }

      const members = await prisma.teamMember.findMany({
        where: {
          teamId,
          leftAt: null,
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
        orderBy: { joinedAt: 'asc' },
      });

      // Invitations: managers only, and never the bearer token (see invitations-read.ts)
      const invitations = await listPendingInvitationsFor(teamId, {
        teamRole: membership?.role,
        globalRole: user.role,
      });

      return NextResponse.json({
        members,
        ...(invitations ? { invitations } : {}),
        total: members.length,
      });
    } catch (error) {
      logger.error('Failed to fetch team members:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to fetch team members' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.TEAM_VIEW
);

/**
 * POST /api/teams/[teamId]/members - Invite new member
 */
export const POST = withUnifiedRateLimit(
  createProtectedHandler(
    async (
      req: NextRequest,
      { params }: { params: Promise<{ teamId: string }> }
    ) => {
      const user = (req as any).user;
      const { teamId } = await params;

      try {
        // The membership of the path's team is the only check (a team role is not a global permission: SEC-6); it
        // comes before the body is read, so a caller who may not invite is refused whatever they send
        const membership = await prisma.teamMember.findFirst({
          where: {
            teamId,
            userId: user.id,
            leftAt: null,
            role: { in: ['OWNER', 'ADMIN'] },
          },
        });

        const who = {
          globalRole: user.role as string,
          membershipRole: membership?.role ?? null,
        };
        if (!mayInvite(who, 'MEMBER')) {
          return NextResponse.json(
            { error: 'Not authorized to invite team members' },
            { status: 403 }
          );
        }

        const body = await readTeamJsonBody(req);
        if (body instanceof NextResponse) return body;
        const validatedData = inviteMemberSchema.parse(body.value);

        // Only an OWNER (or a SUPER_ADMIN) can invite a new OWNER: an ADMIN of the team must not be able to hand out
        // the role above its own
        if (!mayInvite(who, validatedData.role)) {
          return NextResponse.json(
            { error: 'Only an owner can invite an owner' },
            { status: 403 }
          );
        }

        // Use the invitation service
        const result = await TeamInvitationService.createInvitation(
          teamId,
          validatedData.email,
          user.id,
          {
            role: validatedData.role,
            message: validatedData.message,
            inviterGlobalRole: user.role,
            ipAddress: getClientIp(req),
          }
        );

        if (!result.success) return inviteRefusal(result.error);

        return NextResponse.json(
          {
            message: 'Invitation sent successfully',
            invitationId: result.invitationId,
          },
          { status: 201 }
        );
      } catch (error) {
        if (error instanceof z.ZodError) {
          return NextResponse.json(
            { error: 'Invalid request data', details: error.issues },
            { status: 400 }
          );
        }

        logger.error('Failed to invite member:', error);
        const dbTimeout = dbTimeoutResponseOrNull(error);
        if (dbTimeout) return dbTimeout;
        return NextResponse.json(
          { error: 'Failed to invite member' },
          { status: 500 }
        );
      }
    }
  ),
  INVITE_LIMITS
) as (
  req: NextRequest,
  context: { params: Promise<{ teamId: string }> }
) => Promise<Response>;

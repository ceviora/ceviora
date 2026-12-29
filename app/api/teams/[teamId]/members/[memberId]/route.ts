import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { AuditService } from '@/app/lib/services/audit';
import { MANAGER_ROLES } from '@/app/lib/supply-chain/management';
import { changeTeamMember } from '@/app/lib/teams/member-change';
import type { MemberChangeResult } from '@/app/lib/teams/member-change';
import { z } from 'zod';
import { readTeamJsonBody } from '@/app/lib/teams/read-team-body';
import { logger } from '@/app/lib/monitoring/logger';
import { getClientIp } from '@/lib/client-ip';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

const updateMemberSchema = z.object({
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']),
});

/** The answer for a change that did not happen (the decision itself is made in `changeTeamMember`, under the lock) */
function refusal(
  result: Exclude<MemberChangeResult, { status: 'ok' }>
): NextResponse {
  if (result.status === 'not-found')
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  return NextResponse.json(
    { error: result.error },
    { status: result.status === 'forbidden' ? 403 : 400 }
  );
}

/** A 404 before the lock is taken: the target is read again inside it, this read decides nothing else */
const memberExists = async (teamId: string, memberId: string) =>
  (await prisma.teamMember.findFirst({
    where: { id: memberId, teamId, leftAt: null },
    select: { id: true },
  })) !== null;

/**
 * A quick refusal for someone who is not a member of the team at all (no lock, no write). It only turns away the
 * obvious; whether the caller may do this to this member is decided again inside the lock.
 */
const isTeamMember = async (
  teamId: string,
  userId: string,
  managerOnly: boolean
) =>
  (await prisma.teamMember.findFirst({
    where: {
      teamId,
      userId,
      leftAt: null,
      ...(managerOnly ? { role: { in: [...MANAGER_ROLES] } } : {}),
    },
    select: { id: true },
  })) !== null;

/**
 * PATCH /api/teams/[teamId]/members/[memberId] - Update member role
 */
export const PATCH = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string; memberId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId, memberId } = await params;

    try {
      if (
        user.role !== 'SUPER_ADMIN' &&
        !(await isTeamMember(teamId, user.id, true))
      ) {
        return NextResponse.json(
          { error: 'Not authorized to manage team members' },
          { status: 403 }
        );
      }

      const body = await readTeamJsonBody(req);
      if (body instanceof NextResponse) return body;
      const validatedData = updateMemberSchema.parse(body.value);

      if (!(await memberExists(teamId, memberId))) {
        return NextResponse.json(
          { error: 'Member not found' },
          { status: 404 }
        );
      }

      const result = await changeTeamMember(
        teamId,
        memberId,
        { id: user.id, role: user.role },
        { kind: 'role', role: validatedData.role }
      );
      if (result.status !== 'ok') return refusal(result);

      await AuditService.logTeamEvent(
        'MEMBER_ROLE_CHANGED',
        user.id,
        teamId,
        {
          memberId: result.userId,
          fromRole: result.fromRole,
          toRole: validatedData.role,
        },
        getClientIp(req)
      );

      return NextResponse.json(result.member);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          { error: 'Invalid request data', details: error.issues },
          { status: 400 }
        );
      }

      logger.error('Failed to update member:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to update member' },
        { status: 500 }
      );
    }
  }
);

/**
 * DELETE /api/teams/[teamId]/members/[memberId] - Remove member from team
 */
export const DELETE = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string; memberId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId, memberId } = await params; // Next.js 16: params is a Promise

    try {
      if (!(await memberExists(teamId, memberId))) {
        return NextResponse.json(
          { error: 'Member not found' },
          { status: 404 }
        );
      }

      // Someone who is not in the team can only be a SUPER_ADMIN here; the rest is decided inside the lock
      if (
        user.role !== 'SUPER_ADMIN' &&
        !(await isTeamMember(teamId, user.id, false))
      ) {
        return NextResponse.json(
          { error: 'Not authorized to remove this member' },
          { status: 403 }
        );
      }

      // Users can remove themselves, or admins/owners can remove others (decided inside the lock)
      const result = await changeTeamMember(
        teamId,
        memberId,
        { id: user.id, role: user.role },
        { kind: 'remove' }
      );
      if (result.status !== 'ok') return refusal(result);

      await AuditService.logTeamEvent(
        'MEMBER_REMOVED',
        user.id,
        teamId,
        {
          removedUserId: result.userId,
          selfRemoval: result.selfRemoval,
        },
        getClientIp(req)
      );

      return NextResponse.json({ message: 'Member removed successfully' });
    } catch (error) {
      logger.error('Failed to remove member:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to remove member' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.TEAM_VIEW // Lower permission as users can remove themselves
);

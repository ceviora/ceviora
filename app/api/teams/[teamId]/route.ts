import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { teamNameConflictResponse } from '@/app/lib/teams/team-name-conflict';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { listPendingInvitationsFor } from '@/app/lib/teams/invitations-read';
import { AuditService } from '@/app/lib/services/audit';
import { z } from 'zod';
import {
  readTeamJsonBody,
  TEAM_DESCRIPTION_MAX_LENGTH,
} from '@/app/lib/teams/read-team-body';
import { errorCode } from '@/app/lib/monitoring/error-code';
import { logger } from '@/app/lib/monitoring/logger';
import { getClientIp } from '@/lib/client-ip';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

const updateTeamSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  description: z
    .string()
    .max(TEAM_DESCRIPTION_MAX_LENGTH)
    .nullable()
    .optional(),
  isActive: z.boolean().optional(),
});

/**
 * GET /api/teams/[teamId] - Get team details
 */
export const GET = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId } = await params;

    try {
      // Check if user is a member of the team
      const membership = await prisma.teamMember.findFirst({
        where: {
          teamId,
          userId: user.id,
          leftAt: null,
        },
      });

      if (!membership && user.role !== 'SUPER_ADMIN') {
        return NextResponse.json(
          { error: 'Not authorized to view this team' },
          { status: 403 }
        );
      }

      const team = await prisma.team.findUnique({
        where: { id: teamId },
        include: {
          members: {
            where: { leftAt: null },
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
          },
          _count: {
            select: {
              members: {
                where: { leftAt: null },
              },
            },
          },
        },
      });

      if (!team) {
        return NextResponse.json({ error: 'Team not found' }, { status: 404 });
      }

      const invitations = await listPendingInvitationsFor(teamId, {
        teamRole: membership?.role,
        globalRole: user.role,
      });

      return NextResponse.json({
        ...team,
        ...(invitations ? { invitations } : {}),
        userRole: membership?.role,
      });
    } catch (error) {
      logger.error('Failed to fetch team:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to fetch team' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.TEAM_VIEW
);

/**
 * PATCH /api/teams/[teamId] - Update team
 */
export const PATCH = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId } = await params; // Next.js 16: params is a Promise (a sync read is undefined and the membership filter matches every team)

    try {
      // Check if user has permission to update the team
      const membership = await prisma.teamMember.findFirst({
        where: {
          teamId,
          userId: user.id,
          leftAt: null,
          role: { in: ['OWNER', 'ADMIN'] },
        },
      });

      if (!membership && user.role !== 'SUPER_ADMIN') {
        return NextResponse.json(
          { error: 'Not authorized to update this team' },
          { status: 403 }
        );
      }

      const body = await readTeamJsonBody(req);
      if (body instanceof NextResponse) return body;
      const validatedData = updateTeamSchema.parse(body.value);

      const team = await prisma.team.update({
        where: { id: teamId },
        data: {
          name: validatedData.name,
          description: validatedData.description,
          isActive: validatedData.isActive,
          updatedAt: new Date(),
        },
      });

      // Log audit event
      await AuditService.logTeamEvent(
        'TEAM_UPDATED',
        user.id,
        teamId,
        validatedData,
        getClientIp(req)
      );

      return NextResponse.json(team);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          { error: 'Invalid request data', details: error.issues },
          { status: 400 }
        );
      }

      const nameTaken = teamNameConflictResponse(error);
      if (nameTaken) return nameTaken;

      logger.error('Failed to update team:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to update team' },
        { status: 500 }
      );
    }
  }
);

/**
 * DELETE /api/teams/[teamId] - Delete team (soft delete)
 */
export const DELETE = createProtectedHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ teamId: string }> }
  ) => {
    const user = (req as any).user;
    const { teamId } = await params; // Next.js 16: params is a Promise (a sync read is undefined and the membership filter matches every team)

    try {
      // Only team owner or super admin can delete
      const membership = await prisma.teamMember.findFirst({
        where: {
          teamId,
          userId: user.id,
          leftAt: null,
          role: 'OWNER',
        },
      });

      if (!membership && user.role !== 'SUPER_ADMIN') {
        return NextResponse.json(
          { error: 'Only team owner can delete the team' },
          { status: 403 }
        );
      }

      // Soft delete the team, once: the time of the deletion starts the 30 days after which the data of its projects is
      // removed (deleted-projects.ts), so a repeated request must not move it
      await prisma.team.update({
        where: { id: teamId, deletedAt: null },
        data: {
          deletedAt: new Date(),
          isActive: false,
        },
      });

      // Log audit event
      await AuditService.logTeamEvent(
        'TEAM_DELETED',
        user.id,
        teamId,
        {},
        getClientIp(req)
      );

      return NextResponse.json({ message: 'Team deleted successfully' });
    } catch (error) {
      // No such team, or deleted already
      if (errorCode(error) === 'P2025')
        return NextResponse.json({ error: 'Team not found' }, { status: 404 });
      logger.error('Failed to delete team:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to delete team' },
        { status: 500 }
      );
    }
  }
);

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { teamNameConflictResponse } from '@/app/lib/teams/team-name-conflict';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { AuditService } from '@/app/lib/services/audit';
import { z } from 'zod';
import {
  readTeamJsonBody,
  TEAM_DESCRIPTION_MAX_LENGTH,
} from '@/app/lib/teams/read-team-body';
import { logger } from '@/app/lib/monitoring/logger';
import { getClientIp } from '@/lib/client-ip';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

// Validation schemas
const createTeamSchema = z.object({
  name: z.string().min(2).max(100),
  description: z.string().max(TEAM_DESCRIPTION_MAX_LENGTH).optional(),
  slug: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-z0-9-]+$/),
});

/**
 * GET /api/teams - List teams for the current user
 */
export const GET = createProtectedHandler(async (req: NextRequest) => {
  const user = (
    req as any & {
      user: { id: string; email: string; name?: string; role: string };
    }
  ).user;

  try {
    // Get teams where user is a member
    const teams = await prisma.team.findMany({
      where: {
        members: {
          some: {
            userId: user.id,
            leftAt: null,
          },
        },
        deletedAt: null,
      },
      include: {
        // Only the caller's own membership (their role): the other members are read from the one team's screen
        members: {
          where: { leftAt: null, userId: user.id },
          select: { role: true },
        },
        _count: {
          select: {
            members: {
              where: { leftAt: null },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Add user's role in each team
    const teamsWithUserRole = teams.map(team => {
      const userMembership = team.members[0];
      const { members: _members, ...rest } = team;
      return {
        ...rest,
        userRole: userMembership?.role, // Safe: optional chaining already used
      };
    });

    return NextResponse.json({
      teams: teamsWithUserRole,
      total: teamsWithUserRole.length,
    });
  } catch (error) {
    logger.error('Failed to fetch teams:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Failed to fetch teams' },
      { status: 500 }
    );
  }
}, PERMISSIONS.TEAM_VIEW);

/**
 * POST /api/teams - Create a new team
 */
export const POST = createProtectedHandler(async (req: NextRequest) => {
  const user = (req as any).user;

  try {
    const body = await readTeamJsonBody(req);
    if (body instanceof NextResponse) return body;
    const validatedData = createTeamSchema.parse(body.value);

    // Check if slug is already taken
    const existingTeam = await prisma.team.findUnique({
      where: { slug: validatedData.slug },
    });

    if (existingTeam) {
      return NextResponse.json(
        { error: 'Team slug already exists' },
        { status: 400 }
      );
    }

    // Create team with user as owner
    const team = await prisma.team.create({
      data: {
        name: validatedData.name,
        description: validatedData.description,
        slug: validatedData.slug,
        members: {
          create: {
            userId: user.id,
            role: 'OWNER',
          },
        },
      },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
      },
    });

    // Log audit event
    await AuditService.logTeamEvent(
      'TEAM_CREATED',
      user.id,
      team.id,
      { name: team.name, slug: team.slug },
      getClientIp(req)
    );

    return NextResponse.json(team, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid request data', details: error.issues },
        { status: 400 }
      );
    }

    const nameTaken = teamNameConflictResponse(error);
    if (nameTaken) return nameTaken;

    logger.error('Failed to create team:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Failed to create team' },
      { status: 500 }
    );
  }
}, PERMISSIONS.TEAM_CREATE);

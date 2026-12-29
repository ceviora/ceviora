import { NextRequest, NextResponse } from 'next/server';
import { signWebSocketToken } from '../../_lib/auth';
import { resolveRequestUser } from '@/app/api/_lib/auth/request-auth';
import { prisma } from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import {
  DEV_BYPASS_USER,
  isDevAuthBypassEnabled,
} from '@/app/api/_lib/auth/dev-bypass';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

export async function GET(request: NextRequest) {
  try {
    // The one place that resolves a user (request-auth.ts): claims, then the database (deleted / locked users are
    // refused). The development bypass (opt-in, see dev-bypass.ts) applies only when there is no token.
    const resolution = await resolveRequestUser(request);
    let userId: string | null = resolution.ok ? resolution.user.id : null;
    if (resolution.ok === false) {
      if (resolution.reason === 'unavailable') {
        return NextResponse.json(
          { error: 'Service temporarily unavailable' },
          { status: 503 }
        );
      }
      if (resolution.reason === 'missing' && isDevAuthBypassEnabled()) {
        userId = DEV_BYPASS_USER.id;
      }
    }

    if (!userId) {
      return NextResponse.json(
        {
          error:
            resolution.ok === false &&
            resolution.reason === 'cross-origin-cookie'
              ? 'Forbidden'
              : 'Not authenticated',
        },
        {
          status:
            resolution.ok === false &&
            resolution.reason === 'cross-origin-cookie'
              ? 403
              : 401,
        }
      );
    }

    // Get full user details from database
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        teamMembers: {
          include: {
            team: true,
          },
        },
      },
    });

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // Get the first team membership if any
    const teamMembership = user.teamMembers[0]; // Safe: teamMembers is always an array

    // Generate fresh WebSocket token for Socket.IO
    const wsToken = signWebSocketToken({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    return NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        team: teamMembership
          ? {
              id: teamMembership.team.id,
              name: teamMembership.team.name,
            }
          : null, // Safe: optional chaining already handled in query include
      },
      token: wsToken, // Provide actual WebSocket JWT token
    });
  } catch (error) {
    logger.error('Auth check error:', error);
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

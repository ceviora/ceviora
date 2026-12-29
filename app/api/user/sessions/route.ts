import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { currentSessionId } from '@/app/api/_lib/auth/current-session';
import { logger } from '@/app/lib/monitoring/logger';
import { signOutAllSessions } from '@/app/api/_lib/auth/session-store';
import { expiredSessionCookies } from '@/app/api/_lib/auth/session-cookie';
import { disconnectUserSockets } from '@/app/lib/auth/socket-identity';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

/**
 * GET /api/user/sessions - List active sessions
 */
export const GET = createProtectedHandler(
  async (req: NextRequest) => {
    const user = (req as any).user;

    try {
      const sessions = await prisma.session.findMany({
        where: {
          userId: user.id,
          isActive: true,
          expiresAt: { gte: new Date() },
        },
        select: {
          id: true,
          token: false, // Don't expose tokens
          refreshToken: false, // Don't expose tokens
          lastActivity: true,
          userAgent: true,
          createdAt: true,
          expiresAt: true,
        },
        orderBy: { lastActivity: 'desc' },
      });

      // Mark current session
      const currentId = currentSessionId(req, user.id);
      const sessionsWithCurrent = sessions.map(session => ({
        ...session,
        isCurrent: session.id === currentId,
      }));

      return NextResponse.json({
        sessions: sessionsWithCurrent,
        total: sessions.length,
      });
    } catch (error) {
      logger.error('Failed to fetch sessions:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to fetch sessions' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.USER_VIEW,
  { allowSelf: true, userIdParam: 'id' }
);

/**
 * DELETE /api/user/sessions - sign out everywhere: every session row of the caller is revoked, so no refresh token
 * works any more (ADR-0027), and the caller's own cookies are dropped. Access tokens already issued are rejected at once
 * too (`User.tokensValidAfter`, resolveUserFromToken), and connected sockets are disconnected.
 */
export const DELETE = createProtectedHandler(
  async (req: NextRequest) => {
    const user = (req as any).user;
    try {
      const revoked = await signOutAllSessions(user.id);
      disconnectUserSockets(user.id);
      const response = NextResponse.json({
        message: 'All sessions were signed out.',
        revoked,
      });
      for (const { name, value, options } of expiredSessionCookies()) {
        response.cookies.set(name, value, options);
      }
      return response;
    } catch (error) {
      logger.error('Failed to revoke sessions:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to revoke sessions' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.USER_UPDATE,
  { allowSelf: true, userIdParam: 'id' }
);

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { currentSessionId } from '@/app/api/_lib/auth/current-session';
import { expiredSessionCookies } from '@/app/api/_lib/auth/session-cookie';
import { signOutSession } from '@/app/api/_lib/auth/session-store';
import { disconnectUserSockets } from '@/app/lib/auth/socket-identity';
import { logger } from '@/app/lib/monitoring/logger';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

const sessionIdSchema = z.string().uuid();

/**
 * DELETE /api/user/sessions/[sessionId] - sign one session out (ADR-0027): its refresh token stops working at once;
 * every access token issued so far is rejected too (`User.tokensValidAfter`: the token has no `sid`, so the
 * user's other browsers renew theirs with their refresh token on the next 401). Only the caller's own rows: another user's session id
 * and an id that does not exist are both 404 (the answer does not tell them apart). When it is the session of this
 * browser the cookies are dropped too.
 */
export const DELETE = createProtectedHandler(
  async (
    req: NextRequest,
    context: { params: Promise<{ sessionId: string }> }
  ) => {
    const user = (req as any).user;
    const parsed = sessionIdSchema.safeParse((await context.params).sessionId);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }
    try {
      if (!(await signOutSession(parsed.data, user.id))) {
        return NextResponse.json(
          { error: 'Session not found' },
          { status: 404 }
        );
      }
      const own = currentSessionId(req, user.id) === parsed.data;
      // every access token of the user ended, so every connected socket holds a revoked token
      disconnectUserSockets(user.id);
      const response = NextResponse.json({ message: 'Session signed out.' });
      if (own) {
        for (const { name, value, options } of expiredSessionCookies()) {
          response.cookies.set(name, value, options);
        }
      }
      return response;
    } catch (error) {
      logger.error('Failed to revoke session:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to revoke session' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.USER_UPDATE,
  { allowSelf: true, userIdParam: 'id' }
);

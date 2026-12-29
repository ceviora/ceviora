import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { PERMISSIONS } from '@/app/lib/auth/permissions';
import { PasswordService } from '@/app/lib/auth/password';
import { MAX_PASSWORD_LENGTH } from '@/app/lib/auth/password-hasher';
import { withPasswordChangeBudget } from '@/app/lib/auth/password-change-budget';
import { AuditService } from '@/app/lib/services/audit';
import { getAccountLockout } from '@/app/lib/auth/accountLockout';
import { disconnectUserSockets } from '@/app/lib/auth/socket-identity';
import { expiredSessionCookies } from '@/app/api/_lib/auth/session-cookie';
import { z } from 'zod';
import { currentSessionId } from '@/app/api/_lib/auth/current-session';
import { logger } from '@/app/lib/monitoring/logger';
import { getClientIp } from '@/lib/client-ip';
import {
  dbTimeoutResponseOrNull,
  serviceUnavailableResponse,
} from '@/app/api/_lib/utils/db-error-response';
import { passwordHasherUnavailableResponseOrNull } from '@/app/api/_lib/auth/password-hasher-response';
import { rateLimiterService } from '@/app/api/_lib/middleware/rateLimiter';
import { rateLimitedResponse } from '@/app/api/_lib/middleware/rate-limited-response';

// Password change attempts per user in a window: every attempt whose body passed validation counts, whatever comes of
// it (the lockout's 429, the budget's or the hasher's 503, a wrong or a refused password). An attempt with the right
// current password and a new password the policy refuses (or one inside the minimum age) costs a bcrypt comparison but
// is not a failed attempt, so the lockout does not count it: without this, two accounts could keep both places of
// PASSWORD_CHANGE_CONCURRENCY busy (TPA-12). 30 in 15 minutes holds one place about 1.4% of the time (at most two
// comparisons of about 215 ms an attempt) and leaves room for a person retrying passwords the policy refuses. Do not
// lower it without counting the existing tests: some send about 17 changes for one user in one file through the
// in-memory limiter.
const PASSWORD_CHANGE_ATTEMPTS = { limit: 30, window: '15m' } as const;
// The counter's name: the route's path is shared with the profile update, so the change has a counter of its own
const PASSWORD_CHANGE_LIMIT_KEY = '/api/user/profile#password-change';

const updateProfileSchema = z.object({
  name: z.string().min(1).max(100).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().max(MAX_PASSWORD_LENGTH),
  newPassword: z.string().min(12).max(MAX_PASSWORD_LENGTH),
});

/**
 * GET /api/user/profile - Get current user profile
 */
export const GET = createProtectedHandler(
  async (req: NextRequest) => {
    const user = (req as any).user;

    try {
      const profile = await prisma.user.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          emailVerified: true,
          createdAt: true,
          lastLoginAt: true,
          passwordChangedAt: true,
          _count: {
            select: {
              teamMembers: {
                where: { leftAt: null },
              },
              sessions: {
                where: { isActive: true },
              },
            },
          },
        },
      });

      if (!profile) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 });
      }

      // Check password expiry
      const passwordExpiry = await PasswordService.checkPasswordExpiry(user.id);

      // Get active sessions
      const sessions = await prisma.session.findMany({
        where: {
          userId: user.id,
          isActive: true,
          expiresAt: { gte: new Date() },
        },
        select: {
          id: true,
          lastActivity: true,
          userAgent: true,
          createdAt: true,
        },
        orderBy: { lastActivity: 'desc' },
      });

      // The session of this browser is told apart by the sid of its refresh cookie (the access token has none)
      const currentId = currentSessionId(req, user.id);
      return NextResponse.json({
        ...profile,
        passwordExpiry,
        activeSessions: sessions.map(session => ({
          ...session,
          isCurrent: session.id === currentId,
        })),
        permissions: user.permissions,
      });
    } catch (error) {
      logger.error('Failed to fetch profile:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to fetch profile' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.USER_VIEW,
  { allowSelf: true, userIdParam: 'id' }
);

/**
 * PATCH /api/user/profile - Update current user profile
 */
export const PATCH = createProtectedHandler(
  async (req: NextRequest) => {
    const user = (req as any).user;

    try {
      const body = await req.json();
      const validatedData = updateProfileSchema.parse(body);

      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          name: validatedData.name,
          updatedAt: new Date(),
        },
        select: {
          id: true,
          email: true,
          name: true,
        },
      });

      // Log audit event
      await AuditService.logDataAccess(
        user.id,
        'user_profile',
        user.id,
        'UPDATE',
        validatedData,
        getClientIp(req)
      );

      return NextResponse.json(updatedUser);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return NextResponse.json(
          { error: 'Invalid request data', details: error.issues },
          { status: 400 }
        );
      }

      logger.error('Failed to update profile:', error);
      const dbTimeout = dbTimeoutResponseOrNull(error);
      if (dbTimeout) return dbTimeout;
      return NextResponse.json(
        { error: 'Failed to update profile' },
        { status: 500 }
      );
    }
  },
  PERMISSIONS.USER_UPDATE,
  { allowSelf: true, userIdParam: 'id' }
);

const UNAVAILABLE_BODY = { error: 'Service temporarily unavailable' };

// The 429 for a user whose current-password check is locked (Retry-After is the rest of the lock), or null
function lockedOutResponseOrNull(status: {
  isLocked: boolean;
  lockoutDuration?: number;
}): NextResponse | null {
  if (!status.isLocked) return null;
  const retryAfter = Math.max(
    1,
    Math.ceil((status.lockoutDuration ?? 60_000) / 1000)
  );
  const tooMany = NextResponse.json(
    { error: 'Too many failed attempts. Try again later.' },
    { status: 429 }
  );
  tooMany.headers.set('Retry-After', String(retryAfter));
  return tooMany;
}

// A wrong current password counts toward the lock of the current-password check (a thread or limit refusal does not)
async function countWrongCurrentPassword(
  reason: string | undefined,
  lockout: ReturnType<typeof getAccountLockout>,
  lockKey: string,
  req: NextRequest
): Promise<void> {
  if (reason !== 'invalid-current-password') return;
  await lockout.recordFailedAttempt(
    undefined,
    lockKey,
    req.headers.get('user-agent') ?? undefined
  );
}

// Over the attempt limit of the user, or the limit could not be checked (refused all the same, fail-closed): a 429 with
// when to come back, before the lockout check, the budget or any bcrypt. The log and the message tell the two apart.
function attemptsRefusedResponse(
  attempts: { retryAfter?: number; failed?: true },
  userId: string
): NextResponse {
  logger.warn(
    attempts.failed
      ? 'Password change refused: the attempt limit could not be checked'
      : 'Password change refused: too many attempts by this user',
    { userId }
  );
  return rateLimitedResponse(
    attempts.failed
      ? 'Password change is temporarily unavailable, please try again later'
      : 'Too many password change attempts, please try again later',
    attempts.retryAfter,
    1
  );
}

// The 503 for a change that the limits refused (logged by reason, so the cases can be told apart)
function changeRefusedResponse(
  reason: 'budget-full' | 'user-busy',
  userId: string
): NextResponse {
  logger.warn(
    reason === 'user-busy'
      ? 'Password change refused: another change by this user is in flight'
      : 'Password change refused: the password change budget is full',
    { userId }
  );
  return serviceUnavailableResponse(UNAVAILABLE_BODY);
}

// The response for an error of a password change: a bad body (400), the bcrypt threads that cannot answer (503: not a
// wrong password, so no failed attempt is counted and the stored hash is untouched), a database timeout (503), or a 500
function changePasswordErrorResponse(
  error: unknown,
  userId: string
): NextResponse {
  if (error instanceof z.ZodError) {
    return NextResponse.json(
      { error: 'Invalid request data', details: error.issues },
      { status: 400 }
    );
  }
  const unavailable = passwordHasherUnavailableResponseOrNull(
    error,
    UNAVAILABLE_BODY
  );
  if (unavailable) {
    logger.warn('Password change refused: the password hasher is unavailable', {
      userId,
      code: (error as { code?: string }).code,
    });
    return unavailable;
  }
  logger.error('Failed to change password:', error);
  return (
    dbTimeoutResponseOrNull(error) ??
    NextResponse.json({ error: 'Failed to change password' }, { status: 500 })
  );
}

/**
 * POST /api/user/profile/change-password - Change password
 */
export const POST = createProtectedHandler(
  async (req: NextRequest) => {
    const user = (req as any).user;

    try {
      const body = await req.json();
      const validatedData = changePasswordSchema.parse(body);

      const attempts = await rateLimiterService.check(req, {
        ...PASSWORD_CHANGE_ATTEMPTS,
        keyPath: PASSWORD_CHANGE_LIMIT_KEY,
        userId: user.id,
      });
      if (!attempts.success) return attemptsRefusedResponse(attempts, user.id);

      // Brute force on the current password (a stolen session): 5 failures lock the attempts for 15 minutes. Own key
      // (not the login's user key): a stolen session must not lock the owner's login.
      const lockout = getAccountLockout();
      const lockKey = `pwchange:${user.id}`;
      const lockedOut = lockedOutResponseOrNull(
        await lockout.isLocked(undefined, lockKey)
      );
      if (lockedOut) return lockedOut;

      // Its own small limit (the login budget does not count a change), so changes cannot fill the bcrypt threads' queue
      const changed = await withPasswordChangeBudget(user.id, () =>
        PasswordService.changePassword(
          user.id,
          validatedData.currentPassword,
          validatedData.newPassword,
          getClientIp(req)
        )
      );
      // `in` narrows the union under every tsconfig (the full check does not narrow on `!admitted`)
      if ('reason' in changed)
        return changeRefusedResponse(changed.reason, user.id);
      const result = changed.value;

      if (!result.success) {
        await countWrongCurrentPassword(result.reason, lockout, lockKey, req);
        return NextResponse.json(
          { error: 'Password change failed', errors: result.errors },
          { status: 400 }
        );
      }

      await lockout.clearLockout(undefined, lockKey);
      // Connected sockets hold a revoked token: close them (cluster-wide with the Redis adapter)
      disconnectUserSockets(user.id);

      // changePassword has revoked every session row of the user (refresh tokens stop working); the cookies are
      // dropped below. Access tokens are rejected by passwordChangedAt.

      // passwordChangedAt is now: every access token issued before it, this request's own included, is rejected
      // (resolveUserFromToken). Drop the cookies so the browser goes to the login page instead of looping on 401.
      const response = NextResponse.json({
        message:
          'Password changed successfully. All sessions were signed out; sign in again.',
        sessionsRevoked: true,
        reauthRequired: true,
      });
      for (const { name, value, options } of expiredSessionCookies()) {
        response.cookies.set(name, value, options);
      }
      return response;
    } catch (error) {
      return changePasswordErrorResponse(error, user.id);
    }
  },
  PERMISSIONS.USER_UPDATE,
  { allowSelf: true, userIdParam: 'id' }
);

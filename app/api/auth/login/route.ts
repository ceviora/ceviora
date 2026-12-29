import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  createSessionIfHashUnchanged,
  isLoginLocked,
  recordFailedLogin,
  type SessionHandle,
} from '@/app/api/_lib/auth/session-store';
import { describeUserAgent } from '@/app/lib/auth/device-label';
import { randomUUID } from 'node:crypto';
import { setAuthCookies, signWebSocketToken } from '../../_lib/auth';
import { authLogger } from '@/app/lib/monitoring/logger';
import { rateLimiter } from '@/app/api/_lib/middleware/rateLimiter';
import { getClientIp } from '@/lib/client-ip';
import { z } from 'zod';
import { PasswordService } from '@/app/lib/auth/password';
import {
  comparePassword,
  MAX_PASSWORD_LENGTH,
} from '@/app/lib/auth/password-hasher';
import {
  describeCrossOrigin,
  isJsonContentType,
  isSameOriginRequest,
} from '@/app/api/_lib/auth/same-origin';
import {
  dbTimeoutResponseOrNull,
  serviceUnavailableResponse,
} from '@/app/api/_lib/utils/db-error-response';
import { passwordHasherUnavailableResponseOrNull } from '@/app/api/_lib/auth/password-hasher-response';
import {
  passwordCheckBudgetFull,
  withPasswordCheckBudget,
} from '@/app/lib/auth/password-check-budget';
import { isDbTimeoutError } from '@/lib/db-errors';
import { countLoginBusy } from '@/app/api/_lib/auth/login-metrics';
import {
  LOCKOUT_DURATION,
  MAX_LOGIN_ATTEMPTS,
} from '@/app/api/_lib/auth/login-lock';

// Force Node.js runtime for JWT compatibility
export const runtime = 'nodejs';

// email / password as the client sends them; a wrong type or an absurd length is a 400, not a 500 from the query
const loginBodySchema = z.object({
  email: z.string().min(1).max(254),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

const remainingMinutes = (lockedUntil: Date) =>
  Math.ceil((lockedUntil.getTime() - Date.now()) / 1000 / 60);

const lockedResponse = (lockedUntil: Date) =>
  NextResponse.json(
    {
      error: 'Account is temporarily locked due to too many failed attempts',
      lockedUntil: lockedUntil.toISOString(),
      retryAfterMinutes: remainingMinutes(lockedUntil),
    },
    { status: 423 } // 423 Locked
  );

// Count the failed login and answer it: a 423 once the account is locked (it is a 423 for every login that reaches
// the lock, a wrong password or a right one), a 401 otherwise. The number of attempts left is logged, not sent: it
// would tell whether the account exists.
async function failedLoginResponse(
  user: { id: string; email: string },
  clientIp: string,
  now: Date
): Promise<NextResponse> {
  const {
    failedLoginAttempts: newFailedAttempts,
    lockedUntil,
    lockedNow,
  } = await recordFailedLogin(user.id, now, {
    maxAttempts: MAX_LOGIN_ATTEMPTS,
    lockoutMs: LOCKOUT_DURATION,
  });

  if (newFailedAttempts >= MAX_LOGIN_ATTEMPTS && lockedUntil) {
    // The lock in force is not extended, so a failure that finds it already there is not a new lock
    authLogger.warn(
      lockedNow
        ? 'Account locked due to failed login attempts'
        : 'Failed login on a locked account',
      {
        clientIp,
        userId: user.id,
        email: user.email,
        failedAttempts: newFailedAttempts,
        lockedUntil: lockedUntil.toISOString(),
      }
    );
    return lockedResponse(lockedUntil);
  }

  authLogger.warn('Invalid password attempt', {
    clientIp,
    userId: user.id,
    email: user.email,
    failedAttempts: newFailedAttempts,
    attemptsRemaining: MAX_LOGIN_ATTEMPTS - newFailedAttempts,
  });
  return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
}

// The password check is over its budget: one answer for an account that exists and one that does not, and no bcrypt
// ran for it. Retry-After is about the time the checks in flight need.
const BUSY_BODY = {
  error: 'Service temporarily unavailable',
  code: 'LOGIN_BUSY',
};

const busyResponse = (clientIp: string) => {
  countLoginBusy();
  authLogger.warn('Login refused: the password check budget is full', {
    clientIp,
  });
  return serviceUnavailableResponse(BUSY_BODY);
};

// The password hasher (the bcrypt threads) cannot answer: the same 503 as a full budget, for an account that exists and
// one that does not. It is not a wrong password: no failed attempt is counted and no lock is set. It is counted in
// ceviora_auth_password_hasher_unavailable_total by the hasher.
const hasherUnavailableOrNull = (error: unknown, clientIp: string) => {
  const response = passwordHasherUnavailableResponseOrNull(error, BUSY_BODY);
  if (response) {
    authLogger.warn('Login refused: the password hasher is unavailable', {
      clientIp,
    });
  }
  return response;
};

// The bcrypt comparison of an account that exists, under the budget: the result, or the response to send (a 503 over the
// budget, a 401 when bcrypt itself fails).
async function checkPassword(
  user: { id: string; passwordHash: string },
  password: string,
  clientIp: string
): Promise<boolean | NextResponse> {
  try {
    const checked = await withPasswordCheckBudget(() =>
      comparePassword(password, user.passwordHash)
    );
    return checked.admitted ? checked.value : busyResponse(clientIp);
  } catch (verifyError) {
    const unavailable = hasherUnavailableOrNull(verifyError, clientIp);
    if (unavailable) return unavailable;
    authLogger.error(
      'Password verification error',
      { clientIp, userId: user.id },
      verifyError as Error
    );
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }
}

// A login for an email with no account, or a deleted one, does what a wrong password on a live account does: one
// bcrypt comparison under the budget, then one failure UPDATE (here on an id that is no row). The UPDATE needs a pooled
// connection like the real one, so a busy pool gives the same 503 for both. Only a database timeout comes out of it:
// anything else must not turn this 401 into a 500.
async function noAccountResponse(
  password: string,
  clientIp: string,
  now: Date
): Promise<NextResponse> {
  let spent;
  try {
    spent = await withPasswordCheckBudget(() =>
      PasswordService.spendPasswordCheck(password)
    );
  } catch (error) {
    const unavailable = hasherUnavailableOrNull(error, clientIp);
    if (unavailable) return unavailable;
    throw error;
  }
  if (!spent.admitted) return busyResponse(clientIp);
  try {
    await recordFailedLogin(randomUUID(), now, {
      maxAttempts: MAX_LOGIN_ATTEMPTS,
      lockoutMs: LOCKOUT_DURATION,
    });
  } catch (error) {
    if (isDbTimeoutError(error)) throw error;
    authLogger.warn(
      'Failure write for a missing account failed',
      {},
      error as Error
    );
  }
  return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
}

// The email and password of the request, or the 400 to send for a body that is not JSON or not of the right shape
async function readCredentials(
  request: NextRequest,
  clientIp: string
): Promise<z.infer<typeof loginBodySchema> | NextResponse> {
  let body;
  try {
    body = await request.json();
  } catch (parseError) {
    authLogger.error(
      'Failed to parse login JSON',
      { clientIp, parseError: (parseError as Error).message },
      parseError as Error
    );
    return NextResponse.json(
      {
        error: 'Invalid JSON format',
        debug:
          process.env.NODE_ENV === 'development'
            ? { message: (parseError as Error).message }
            : undefined,
      },
      { status: 400 }
    );
  }
  const parsed = loginBodySchema.safeParse(body);
  if (!parsed.success) {
    authLogger.warn('Invalid login body', { clientIp });
    return NextResponse.json(
      { error: 'Email and password are required' },
      { status: 400 }
    );
  }
  return parsed.data;
}

export async function POST(request: NextRequest) {
  const startTime = Date.now();
  let clientIp: string = 'unknown';

  try {
    // Extract client IP for logging
    clientIp = getClientIp(request);

    // Origin first (login CSRF; proxy.ts checks too, but a percent-encoded path can get past its string match),
    // before the rate limiter and the database
    if (!isSameOriginRequest(request)) {
      authLogger.warn(
        'Cross-origin login refused',
        describeCrossOrigin(request)
      );
      return NextResponse.json(
        { error: 'Forbidden', code: 'CROSS_ORIGIN_REQUEST' },
        { status: 403 }
      );
    }

    // Then JSON only: a cross-site form cannot send application/json without a CORS preflight (second layer)
    if (!isJsonContentType(request)) {
      return NextResponse.json(
        { error: 'Content-Type must be application/json' },
        { status: 415 }
      );
    }

    // The log and the session get the device label only (a closed vocabulary), never the raw User-Agent (ADR-0027)
    const deviceLabel = describeUserAgent(request.headers.get('user-agent'));

    // A full budget is refused before the rate limiter and the database: the refusal uses nothing else (no allowance of
    // the rate limit, no Redis or database call), so a flood that fills the budget cannot also use those up
    if (passwordCheckBudgetFull()) return busyResponse(clientIp);

    // Apply rate limiting first
    const rateLimitResponse = await rateLimiter(request);
    if (rateLimitResponse) {
      authLogger.warn('Login rate limited', {
        clientIp,
        userAgent: deviceLabel ?? undefined, // the label only, never the raw header (ADR-0027)
      });
      return rateLimitResponse;
    }

    // Parse the request body
    const credentials = await readCredentials(request, clientIp);
    if (credentials instanceof NextResponse) return credentials;
    const { email, password } = credentials;

    // Find user in database
    const user = await prisma.user.findUnique({
      where: { email },
      include: {
        teamMembers: {
          include: {
            team: true,
          },
        },
      },
    });

    if (!user) {
      authLogger.warn('Login attempt for non-existent user', {
        clientIp,
        email,
      });
      return await noAccountResponse(password, clientIp, new Date());
    }

    // Check if account is locked
    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      authLogger.warn('Login attempt on locked account', {
        clientIp,
        userId: user.id,
        email: user.email,
        lockTimeRemaining: remainingMinutes(user.lockedUntil),
      });
      return lockedResponse(user.lockedUntil);
    }

    // Check if account is soft deleted
    if (user?.deletedAt) {
      authLogger.warn('Login attempt on deleted account', {
        clientIp,
        userId: user.id,
        email,
      });
      return await noAccountResponse(password, clientIp, new Date());
    }

    // Verify the password with bcrypt, under the budget of the process (no bcrypt starts over it)
    const checked = await checkPassword(user, password, clientIp);
    if (typeof checked !== 'boolean') return checked;
    const isValidPassword = checked;

    // The session is created in a transaction that first reads the hash again under the user row lock (a password
    // change takes it too), so a change that committed while bcrypt ran is seen: the credential that was checked is no
    // longer the password, and the login fails like any other wrong password
    const now = new Date();
    const outcome = isValidPassword
      ? await createSessionIfHashUnchanged(
          user.id,
          user.passwordHash,
          now,
          deviceLabel
        )
      : null;

    let session: SessionHandle | null = null;
    if (isLoginLocked(outcome)) {
      // The account was locked after the first check and before the session: no session. It goes on as a wrong
      // password, so the response is the one a wrong password on a locked account gets
      authLogger.warn('Login on an account locked in the meantime', {
        clientIp,
        userId: user.id,
        email: user.email,
        lockTimeRemaining: remainingMinutes(outcome.lockedUntil),
      });
    } else {
      session = outcome;
    }

    if (!session) return await failedLoginResponse(user, clientIp, now);

    authLogger.info('Successful login', {
      clientIp,
      userId: user.id,
      email: user.email,
      userAgent: deviceLabel,
      duration: Date.now() - startTime,
    });

    // Issue cookies with JWTs
    const authPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
    };
    await setAuthCookies(authPayload, { session, now });

    // Generate WebSocket-specific token for Socket.IO
    const wsToken = signWebSocketToken(authPayload, {
      iat: Math.floor(now.getTime() / 1000),
    });

    // Get the first team membership if any
    const teamMembership = user.teamMembers?.[0]; // Safe: user already validated, teamMembers is always an array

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
          : null,
      },
      wsToken, // Include WebSocket token in response
    });
  } catch (error) {
    authLogger.error(
      'Login error',
      {
        clientIp,
        duration: Date.now() - startTime,
      },
      error as Error
    );
    const dbTimeout = dbTimeoutResponseOrNull(error);
    if (dbTimeout) return dbTimeout;
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

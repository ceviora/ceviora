/**
 * Account Lockout Mechanism
 * Implements progressive lockout to prevent brute force attacks
 */

import type { Redis } from 'ioredis';
import { prisma } from '@/app/lib/prisma';
import { authLogger } from '@/app/lib/monitoring/logger';
import { rateLimitIpKey } from '@/lib/client-ip';
import {
  createFailFastRedisClient,
  firstConnection,
  reconnectAfterTimeout,
} from '@/app/api/_lib/middleware/redis-window';

// Redis client for lockout state. With a Redis configured it is the only store: a failed read is "unknown" (locked), it
// does not move to the database (the two would split, and the database may not know a lock that Redis does). The
// database path is for a deployment without Redis (no client is made).
let redisClient: Redis | null = null;
// REDIS_URL is set but the client could not be made (a malformed URL, for example): Redis is still the store this
// deployment is configured for, so the state is unknown (locked), never read from or written to the database (#415 TPA-11)
let redisConfiguredButUnavailable = false;

try {
  if (process.env['REDIS_URL']) {
    // Fail fast: when Redis is down or does not answer, a read is "unknown" at once instead of queueing commands or waiting
    // (only the first read of a process waits for the first connection, up to the command timeout: firstConnection)
    // The client is kept on an error and ioredis reconnects it. createRedisClient already logs a connection error once
    // per message, so there is no second listener here (it would log on every reconnect while Redis is down)
    redisClient = createFailFastRedisClient('account-lockout');
  }
} catch (error) {
  redisConfiguredButUnavailable = true;
  authLogger.error(
    'Redis client for account lockout could not be made; the lockout state is unknown (locked) until it is fixed',
    {},
    error as Error
  );
}

interface LockoutConfig {
  maxAttempts: number;
  lockoutDuration: number; // in milliseconds
  progressiveLockout: boolean;
  resetAfter: number; // reset counter after this time
}

// Lockout configuration
const LOCKOUT_CONFIG: LockoutConfig = {
  maxAttempts: 5,
  lockoutDuration: 15 * 60 * 1000, // 15 minutes
  progressiveLockout: true,
  resetAfter: 24 * 60 * 60 * 1000, // 24 hours
};

interface LockoutState {
  attempts: number;
  lockedUntil?: number;
  firstAttempt: number;
  lastAttempt: number;
}

/** The outcome of one failed attempt for one identifier */
interface LockoutAttemptResult {
  isLocked: boolean;
  attemptsRemaining: number;
  lockoutDuration?: number;
  /**
   * The state could not be read or written (Redis down, timed out, or refusing writes; without Redis, the database
   * refusing the write): reported as locked
   */
  stateUnavailable?: boolean;
}

/** Neither Redis nor the database could tell whether the identifier is locked. */
export class LockoutStateUnavailableError extends Error {
  constructor() {
    super('Lockout state is unavailable');
    this.name = 'LockoutStateUnavailableError';
  }
}

/** How long to report as locked when the lockout state cannot be read (fail closed, retry soon). */
const STATE_UNAVAILABLE_LOCK_MS = 60 * 1000;

/**
 * The keys whose write failed (to Redis, or, without Redis, to the database), with the time until which their state is
 * unknown. A store can answer reads and refuse writes (Redis at maxmemory with `noeviction`, after
 * `stop-writes-on-bgsave-error`; a database that refuses the insert), and then a read says "no state" while the attempts
 * that were not stored add up: so for STATE_UNAVAILABLE_LOCK_MS after a failed write the key is reported as unknown
 * (locked), whatever a read of it would say. Per process, bounded; the oldest entry goes first when it is full.
 */
const unwritable = new Map<string, number>();
const UNWRITABLE_MAX_KEYS = 10_000;

function markUnwritable(key: string, now = Date.now()): void {
  for (const [known, until] of unwritable) {
    if (until <= now) unwritable.delete(known);
  }
  unwritable.delete(key); // so that it counts as the newest
  while (unwritable.size >= UNWRITABLE_MAX_KEYS) {
    const oldest = unwritable.keys().next();
    if (oldest.done) break;
    unwritable.delete(oldest.value);
  }
  unwritable.set(key, now + STATE_UNAVAILABLE_LOCK_MS);
}

function isUnwritable(key: string, now = Date.now()): boolean {
  const until = unwritable.get(key);
  if (until === undefined) return false;
  if (until <= now) {
    unwritable.delete(key);
    return false;
  }
  return true;
}

export class AccountLockout {
  /**
   * Get lockout state for a user/IP combination
   */
  private async getLockoutState(
    identifier: string,
    type: 'user' | 'ip'
  ): Promise<LockoutState | null> {
    const key = `lockout:${type}:${identifier}`;

    // A write of this key failed a moment ago (to Redis or, without Redis, to the database): the state is unknown, a
    // read would not know the attempts not stored
    if (isUnwritable(key)) throw new LockoutStateUnavailableError();
    const redis = redisClient;
    if (redis) {
      try {
        await firstConnection(redis);
        const data = await redis.get(key);
        return data ? JSON.parse(data) : null;
      } catch (error) {
        reconnectAfterTimeout(redis, error);
        authLogger.error(
          'Redis lockout read failed, the lockout state is unknown',
          { identifier, type },
          error as Error
        );
        // Unknown, not "not locked": the caller fails closed
        throw new LockoutStateUnavailableError();
      }
    }
    if (redisConfiguredButUnavailable) throw new LockoutStateUnavailableError();

    // Database path (AuditLog), only without a Redis client. If this fails the state is unknown: throw, and let the
    // caller fail closed.
    try {
      const record = await prisma.auditLog.findFirst({
        where: {
          action: 'LOCKOUT_STATE',
          resourceId: key,
          createdAt: {
            gte: new Date(Date.now() - LOCKOUT_CONFIG.resetAfter),
          },
        },
        // Rows of one key are written by the attempts and the successes of that key. Two in the same millisecond (the
        // id is a random uuid, so there is no tie-break) come only from concurrent requests for the same key, and either
        // row is then a result those requests could have had (#425 CRO-8). `createdAt` comes from the app's clock
        // (Prisma fills it in the client), so this order holds for one app process: the database path assumes one (two
        // processes with clocks apart would order each other's rows by their clocks; with more than one, use Redis)
        orderBy: { createdAt: 'desc' },
      });

      return record?.details ? JSON.parse(record.details as string) : null;
    } catch (error) {
      authLogger.error(
        'Failed to get lockout state',
        { identifier, type },
        error as Error
      );
      throw new LockoutStateUnavailableError();
    }
  }

  /**
   * Set lockout state for a user/IP combination
   */
  private async setLockoutState(
    identifier: string,
    type: 'user' | 'ip',
    state: LockoutState
  ): Promise<void> {
    const key = `lockout:${type}:${identifier}`;

    const redis = redisClient;
    if (redis) {
      try {
        const ttl = Math.max(
          state.lockedUntil ? state.lockedUntil - Date.now() : 0,
          LOCKOUT_CONFIG.resetAfter
        );
        await firstConnection(redis);
        await redis.setex(key, Math.ceil(ttl / 1000), JSON.stringify(state));
        return;
      } catch (error) {
        reconnectAfterTimeout(redis, error);
        authLogger.error(
          'Redis lockout write failed, the attempt is not recorded',
          { identifier, type },
          error as Error
        );
        // Not written to the database: a read never looks there when Redis is configured, so it would only split the state
        markUnwritable(key);
        throw new LockoutStateUnavailableError();
      }
    }
    // Not reached today (every write follows a read, and the read throws first); kept so that a future caller that
    // writes without reading cannot put the state in the database while Redis is configured (#415 TPA-11)
    if (redisConfiguredButUnavailable) throw new LockoutStateUnavailableError();

    try {
      await this.writeDatabaseState(identifier, type, state);
    } catch (error) {
      // Not counted is not "not locked": like a failed Redis write, the key is unknown (locked) for a while
      authLogger.error(
        'Failed to set lockout state',
        { identifier, type },
        error as Error
      );
      markUnwritable(key);
      throw new LockoutStateUnavailableError();
    }
  }

  /**
   * Process one identifier of a failed attempt. A state that cannot be read or written is unknown, and unknown is
   * locked (as `isLocked` reports it): the result says so (`stateUnavailable`) instead of throwing, so that the attempt
   * is still audited.
   */
  private async attemptOrUnknown(
    identifier: string,
    type: 'user' | 'ip',
    now: number
  ): Promise<LockoutAttemptResult> {
    try {
      return await this.processLockoutAttempt(identifier, type, now);
    } catch (error) {
      if (!(error instanceof LockoutStateUnavailableError)) throw error;
      return {
        isLocked: true,
        attemptsRemaining: 0,
        lockoutDuration: STATE_UNAVAILABLE_LOCK_MS,
        stateUnavailable: true,
      };
    }
  }

  /**
   * Record a failed authentication attempt
   */
  async recordFailedAttempt(
    userId?: string,
    ipAddress?: string,
    userAgent?: string
  ): Promise<{
    isLocked: boolean;
    lockoutDuration?: number;
    attemptsRemaining?: number;
  }> {
    const now = Date.now();

    try {
      const untouched: LockoutAttemptResult = {
        isLocked: false,
        attemptsRemaining: LOCKOUT_CONFIG.maxAttempts,
      };
      const userLockout = userId
        ? await this.attemptOrUnknown(userId, 'user', now)
        : untouched;
      const ipLockout = ipAddress
        ? await this.attemptOrUnknown(rateLimitIpKey(ipAddress), 'ip', now)
        : untouched;
      const stateUnavailable = Boolean(
        userLockout.stateUnavailable || ipLockout.stateUnavailable
      );

      // The answer does not depend on the audit row: a failed audit write is logged, and the caller still gets the
      // lockout state (a lock written to Redis a moment ago stays a lock) (#415 TPA-10)
      try {
        await this.auditFailedAttempt(
          { userId, ipAddress, userAgent },
          userLockout,
          ipLockout,
          stateUnavailable
        );
      } catch (error) {
        // The row is missing: the log carries what it would have recorded (not the user agent: no more personal data)
        authLogger.error(
          'Failed to audit a failed attempt',
          {
            action: 'FAILED_LOGIN',
            userId,
            ipAddress,
            userLocked: userLockout.isLocked,
            ipLocked: ipLockout.isLocked,
            stateUnavailable,
          },
          error as Error
        );
      }

      return this.mostRestrictive(
        { userId, ipAddress },
        userLockout,
        ipLockout,
        stateUnavailable
      );
    } catch (error) {
      // An unexpected error (the lockout's own errors are handled above): the state is not known, so fail closed like
      // isLocked does, never "not locked, 5 left"
      authLogger.error(
        'Failed to record failed attempt',
        { action: 'FAILED_LOGIN', userId, ipAddress },
        error as Error
      );
      return {
        isLocked: true,
        attemptsRemaining: 0,
        lockoutDuration: STATE_UNAVAILABLE_LOCK_MS,
      };
    }
  }

  /** The answer to the caller: the most restrictive of the user and the address */
  private mostRestrictive(
    who: { userId?: string; ipAddress?: string },
    userLockout: LockoutAttemptResult,
    ipLockout: LockoutAttemptResult,
    stateUnavailable: boolean
  ): { isLocked: boolean; lockoutDuration: number; attemptsRemaining: number } {
    const isLocked = userLockout.isLocked || ipLockout.isLocked;
    const attemptsRemaining = Math.min(
      userLockout.attemptsRemaining || 0,
      ipLockout.attemptsRemaining || 0
    );

    if (isLocked) {
      authLogger.warn('Account/IP locked due to failed attempts', {
        ...who,
        userLocked: userLockout.isLocked,
        ipLocked: ipLockout.isLocked,
      });
    }

    return {
      isLocked,
      lockoutDuration: stateUnavailable
        ? STATE_UNAVAILABLE_LOCK_MS
        : LOCKOUT_CONFIG.lockoutDuration,
      attemptsRemaining: isLocked ? 0 : attemptsRemaining,
    };
  }

  /** The security event of a failed attempt, in AuditLog (written whether or not the state could be stored) */
  private async auditFailedAttempt(
    who: { userId?: string; ipAddress?: string; userAgent?: string },
    userLockout: LockoutAttemptResult,
    ipLockout: LockoutAttemptResult,
    stateUnavailable: boolean
  ): Promise<void> {
    await prisma.auditLog.create({
      data: {
        action: 'FAILED_LOGIN',
        resource: 'AUTH',
        resourceId: who.userId ? `user:${who.userId}` : `ip:${who.ipAddress}`,
        userId: who.userId,
        ipAddress: who.ipAddress,
        userAgent: who.userAgent,
        details: JSON.stringify({
          userLocked: userLockout.isLocked,
          ipLocked: ipLockout.isLocked,
          userAttemptsRemaining: userLockout.attemptsRemaining,
          ipAttemptsRemaining: ipLockout.attemptsRemaining,
          ...(stateUnavailable ? { stateUnavailable: true } : {}),
          severity: 'HIGH',
        }),
      },
    });
  }

  /**
   * Process lockout attempt for a specific identifier
   */
  private async processLockoutAttempt(
    identifier: string,
    type: 'user' | 'ip',
    now: number
  ): Promise<LockoutAttemptResult> {
    const state = await this.getLockoutState(identifier, type);

    // A state with no attempts is a cleared one (the database path writes it on success): like no state, the failure
    // that follows starts a new window, as after a Redis `del` (#425 TPA-16). Only without a lock: a row that has one is
    // never read as cleared, whoever wrote it (fix/lockout-followups-2 SEC-1)
    if (!state || (state.attempts === 0 && !state.lockedUntil)) {
      // First failed attempt
      const newState: LockoutState = {
        attempts: 1,
        firstAttempt: now,
        lastAttempt: now,
      };

      await this.setLockoutState(identifier, type, newState);
      return {
        isLocked: false,
        attemptsRemaining: LOCKOUT_CONFIG.maxAttempts - 1,
      };
    }

    // Check if currently locked
    if (state.lockedUntil && state.lockedUntil > now) {
      return {
        isLocked: true,
        attemptsRemaining: 0,
        lockoutDuration: state.lockedUntil - now,
      };
    }

    // Check if we should reset the counter
    if (now - state.firstAttempt > LOCKOUT_CONFIG.resetAfter) {
      const newState: LockoutState = {
        attempts: 1,
        firstAttempt: now,
        lastAttempt: now,
      };

      await this.setLockoutState(identifier, type, newState);
      return {
        isLocked: false,
        attemptsRemaining: LOCKOUT_CONFIG.maxAttempts - 1,
      };
    }

    // Increment attempt counter
    const newAttempts = state.attempts + 1;

    if (newAttempts >= LOCKOUT_CONFIG.maxAttempts) {
      // Lock the account
      let lockoutDuration = LOCKOUT_CONFIG.lockoutDuration;

      // Progressive lockout: increase duration for repeat offenders
      if (
        LOCKOUT_CONFIG.progressiveLockout &&
        state.attempts >= LOCKOUT_CONFIG.maxAttempts
      ) {
        const multiplier = Math.min(
          Math.pow(2, Math.floor(newAttempts / LOCKOUT_CONFIG.maxAttempts) - 1),
          8
        );
        lockoutDuration *= multiplier;
      }

      const lockedUntil = now + lockoutDuration;

      const newState: LockoutState = {
        ...state,
        attempts: newAttempts,
        lastAttempt: now,
        lockedUntil,
      };

      await this.setLockoutState(identifier, type, newState);

      return {
        isLocked: true,
        attemptsRemaining: 0,
        lockoutDuration,
      };
    } else {
      // Update attempt counter but don't lock
      const newState: LockoutState = {
        ...state,
        attempts: newAttempts,
        lastAttempt: now,
      };

      await this.setLockoutState(identifier, type, newState);

      return {
        isLocked: false,
        attemptsRemaining: LOCKOUT_CONFIG.maxAttempts - newAttempts,
      };
    }
  }

  /**
   * Check if account/IP is currently locked
   */
  async isLocked(
    userId?: string,
    ipAddress?: string
  ): Promise<{
    isLocked: boolean;
    reason?: 'user' | 'ip' | 'both';
    lockoutDuration?: number;
  }> {
    const now = Date.now();

    try {
      let userLocked = false;
      let ipLocked = false;
      let lockoutDuration = 0;

      if (userId) {
        const userState = await this.getLockoutState(userId, 'user');
        if (userState?.lockedUntil && userState.lockedUntil > now) {
          userLocked = true;
          lockoutDuration = Math.max(
            lockoutDuration,
            userState.lockedUntil - now
          );
        }
      }

      if (ipAddress) {
        const ipState = await this.getLockoutState(
          rateLimitIpKey(ipAddress),
          'ip'
        );
        if (ipState?.lockedUntil && ipState.lockedUntil > now) {
          ipLocked = true;
          lockoutDuration = Math.max(
            lockoutDuration,
            ipState.lockedUntil - now
          );
        }
      }

      const isLocked = userLocked || ipLocked;
      let reason: 'user' | 'ip' | 'both' | undefined;

      if (isLocked) {
        if (userLocked && ipLocked) {
          reason = 'both';
        } else if (userLocked) {
          reason = 'user';
        } else {
          reason = 'ip';
        }
      }

      return {
        isLocked,
        reason,
        lockoutDuration: isLocked ? lockoutDuration : undefined,
      };
    } catch (error) {
      authLogger.error(
        'Failed to check lockout status, treating as locked',
        { userId, ipAddress },
        error as Error
      );
      // Fail closed: an unreadable lockout state must not let a brute-force attempt through
      return {
        isLocked: true,
        reason: userId && ipAddress ? 'both' : userId ? 'user' : 'ip',
        lockoutDuration: STATE_UNAVAILABLE_LOCK_MS,
      };
    }
  }

  /**
   * Clear the lockout state of a user and an address after a success that proves the right to clear it. Callers today
   * (pinned by tests/unit/security/clear-lockout-callers.test.ts): the password change, on the key
   * `pwchange:<user id>` after the current password was verified (app/api/user/profile/route.ts), and the
   * development-only route that clears the loopback addresses (app/api/auth/clear-lockout/route.ts).
   *
   * Not for a login success on the client's real address: an attacker who signs in to an account of their own would
   * clear the address' count and its progressive stage. A caller that clears a real address needs a security review
   * first.
   */
  async clearLockout(userId?: string, ipAddress?: string): Promise<void> {
    const targets: { type: 'user' | 'ip'; identifier: string }[] = [
      ...(userId ? [{ type: 'user' as const, identifier: userId }] : []),
      ...(ipAddress
        ? [{ type: 'ip' as const, identifier: rateLimitIpKey(ipAddress) }]
        : []),
    ];
    const redis = redisClient;
    // Redis is configured but its client could not be made: the state is unknown, there is nothing to clear
    if (!redis && redisConfiguredButUnavailable) return;
    for (const { type, identifier } of targets) {
      if (!redis) {
        // Without Redis the state is the newest LOCKOUT_STATE row of the key: a row with no attempts clears it (#415
        // TPA-15; a read treats it as no state, #425 TPA-16). If it cannot be written the count stays (fail-closed: it
        // expires with resetAfter)
        if (
          !(await this.clearDatabaseState(identifier, type, userId, ipAddress))
        )
          return;
        continue;
      }
      try {
        await firstConnection(redis);
        await redis.del(`lockout:${type}:${identifier}`);
      } catch (error) {
        // The lock stays (fail-closed: it expires on its own); the next call finds the connection rebuilt
        reconnectAfterTimeout(redis, error);
        authLogger.error(
          'Failed to clear lockout state',
          { userId, ipAddress },
          error as Error
        );
        return;
      }
    }
    authLogger.debug('Lockout state cleared', { userId, ipAddress });
  }

  /** Write an empty lockout state (the database path); false when it could not be written */
  private async clearDatabaseState(
    identifier: string,
    type: 'user' | 'ip',
    userId?: string,
    ipAddress?: string
  ): Promise<boolean> {
    const now = Date.now();
    try {
      await this.writeDatabaseState(identifier, type, {
        attempts: 0,
        firstAttempt: now,
        lastAttempt: now,
      });
      return true;
    } catch (error) {
      authLogger.error(
        'Failed to clear lockout state',
        { userId, ipAddress },
        error as Error
      );
      return false;
    }
  }

  /** The one shape of a LOCKOUT_STATE row (the database path); throws what the database throws */
  private async writeDatabaseState(
    identifier: string,
    type: 'user' | 'ip',
    state: LockoutState
  ): Promise<void> {
    await prisma.auditLog.create({
      data: {
        action: 'LOCKOUT_STATE',
        resource: 'AUTH',
        resourceId: `lockout:${type}:${identifier}`,
        userId: type === 'user' ? identifier : undefined,
        ipAddress: type === 'ip' ? identifier : undefined,
        details: JSON.stringify(state),
      },
    });
  }

  /**
   * Get lockout statistics
   */
  async getLockoutStats(): Promise<{
    totalFailedAttempts: number;
    currentlyLocked: number;
    topLockedIPs: Array<{ ip: string; attempts: number }>;
  }> {
    try {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

      const failedAttempts = await prisma.auditLog.count({
        where: {
          action: 'FAILED_LOGIN',
          createdAt: { gte: oneDayAgo },
        },
      });

      // This is a simplified version - in production, you'd query Redis/database for active lockouts
      return {
        totalFailedAttempts: failedAttempts,
        currentlyLocked: 0, // Would require more complex querying
        topLockedIPs: [], // Would require aggregation query
      };
    } catch (error) {
      authLogger.error('Failed to get lockout stats', {}, error as Error);
      return {
        totalFailedAttempts: 0,
        currentlyLocked: 0,
        topLockedIPs: [],
      };
    }
  }
}

// Export singleton instance
let accountLockoutInstance: AccountLockout | null = null;

export function getAccountLockout(): AccountLockout {
  if (!accountLockoutInstance) {
    accountLockoutInstance = new AccountLockout();
    authLogger.info('Account lockout service initialized');
  }
  return accountLockoutInstance;
}

export default AccountLockout;

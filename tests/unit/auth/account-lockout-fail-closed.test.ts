/**
 * The account lockout stays fail-closed on every failure around it (follow-ups of #415, fix/lockout-followups). One file
 * per behaviour, not per audit round:
 * - TPA-10: the answer of recordFailedAttempt does not depend on the audit row; a lock just written stays a lock.
 * - TPA-11 / TPA-12: with REDIS_URL set, a client that cannot be made does not move the lockout to the database: the
 *   state is unknown (locked for 60 seconds), and the database is neither read nor written for it.
 * - CRO-1 / CRO-2 / TDA-1: an unexpected error answers locked, like isLocked, never "not locked, 5 left".
 * - SEC-1 / CRO-4 / CRO-6: a FAILED_LOGIN row that cannot be written is logged with the real result, without the user
 *   agent; CRO-5: the log of an unexpected error names the action.
 * - TPA-13: without Redis, a lockout state that cannot be written to the database is unknown (locked) for a while.
 * - TPA-15: without Redis, a success clears the failures in the database (a row with no attempts).
 * The follow-ups of #425 are in account-lockout-clear.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { create, findFirst, redis, makeClient, ipKey, logger } = vi.hoisted(
  () => {
    const redis = { get: vi.fn(), setex: vi.fn(), del: vi.fn(), on: vi.fn() };
    return {
      create: vi.fn(),
      findFirst: vi.fn(),
      redis,
      makeClient: vi.fn((): unknown => redis),
      ipKey: vi.fn((ip: string) => ip),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
  }
);

vi.mock('@/app/api/_lib/middleware/redis-window', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/middleware/redis-window')
  >()),
  createFailFastRedisClient: makeClient,
}));
vi.mock('@/lib/client-ip', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client-ip')>()),
  rateLimitIpKey: ipKey,
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { auditLog: { findFirst, create } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ authLogger: logger }));

const contextOf = (message: string) => {
  const calls = logger.error.mock.calls.filter(([m]) => m === message);
  expect(calls).toHaveLength(1);
  return calls[0]![1] as Record<string, unknown>;
};

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  create.mockReset().mockResolvedValue({});
  findFirst.mockReset().mockResolvedValue(null);
  redis.get.mockReset().mockResolvedValue(null);
  redis.setex.mockReset().mockResolvedValue('OK');
  makeClient.mockReset().mockImplementation(() => redis);
  ipKey.mockReset().mockImplementation((ip: string) => ip);
  for (const fn of Object.values(logger)) fn.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('TPA-10: a failed audit write does not change the answer', () => {
  it('the fifth failure answers locked even when the FAILED_LOGIN row cannot be written', async () => {
    const stored = {
      attempts: 4,
      firstAttempt: Date.now() - 1000,
      lastAttempt: Date.now() - 500,
    };
    redis.get.mockResolvedValue(JSON.stringify(stored));
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(create).toHaveBeenCalled();
    expect(redis.setex).toHaveBeenCalled();
    expect(result).toMatchObject({ isLocked: true, attemptsRemaining: 0 });
  });

  it('a first failure with a failed audit write still counts down (not "5 left")', async () => {
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: false, attemptsRemaining: 4 });
  });
});

describe('TPA-11: REDIS_URL set but the client cannot be made', () => {
  beforeEach(() => {
    makeClient.mockImplementation(() => {
      throw new Error('Invalid URL');
    });
  });

  it('isLocked answers locked for 60 seconds and does not read the database', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().isLocked('user-1');

    expect(result.isLocked).toBe(true);
    expect(result.lockoutDuration).toBe(60_000);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('recordFailedAttempt answers locked and writes no LOCKOUT_STATE row', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: true, attemptsRemaining: 0 });
    const actions = create.mock.calls.map(
      ([arg]) => (arg as { data: { action: string } }).data.action
    );
    expect(actions).not.toContain('LOCKOUT_STATE');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('without REDIS_URL the database path is still used', async () => {
    vi.stubEnv('REDIS_URL', '');
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().isLocked('user-1');

    expect(makeClient).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalled();
  });
});

describe('an unexpected error fails closed (CRO-1, CRO-2, TDA-1)', () => {
  it('the user side written as locked, then the address side throws: the answer is locked, not "5 left"', async () => {
    redis.get.mockResolvedValue(
      JSON.stringify({
        attempts: 4,
        firstAttempt: Date.now() - 1000,
        lastAttempt: Date.now() - 500,
      })
    );
    ipKey.mockImplementation(() => {
      throw new Error('unexpected');
    });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt(
      'user-1',
      '203.0.113.7'
    );

    expect(redis.setex).toHaveBeenCalled();
    expect(result).toEqual({
      isLocked: true,
      attemptsRemaining: 0,
      lockoutDuration: 60_000,
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to record failed attempt',
      expect.anything(),
      expect.any(Error)
    );
  });
});

describe('a FAILED_LOGIN row that cannot be written is logged (SEC-1)', () => {
  it('logs one error with what the row would have recorded, and no user agent', async () => {
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt(
      'user-1',
      undefined,
      'Mozilla/5.0 secret-agent'
    );

    const calls = logger.error.mock.calls.filter(
      ([message]) => message === 'Failed to audit a failed attempt'
    );
    expect(calls).toHaveLength(1);
    const context = calls[0]![1] as Record<string, unknown>;
    expect(context).toMatchObject({
      action: 'FAILED_LOGIN',
      userId: 'user-1',
      userLocked: false,
      ipLocked: false,
      stateUnavailable: false,
    });
    expect(JSON.stringify(context)).not.toContain('secret-agent');
  });
});

describe('the write guard when the client cannot be made (TPA-12)', () => {
  it('setLockoutState throws LockoutStateUnavailableError and writes nothing to the database', async () => {
    makeClient.mockImplementation(() => {
      throw new Error('Invalid URL');
    });
    const { AccountLockout, LockoutStateUnavailableError } =
      await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout() as unknown as {
      setLockoutState(
        id: string,
        type: 'user' | 'ip',
        state: object
      ): Promise<void>;
    };

    await expect(
      lockout.setLockoutState('user-1', 'user', {
        attempts: 1,
        firstAttempt: 0,
        lastAttempt: 0,
      })
    ).rejects.toBeInstanceOf(LockoutStateUnavailableError);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('CRO-4 / CRO-6: the lost audit row is logged with the real result', () => {
  it('a fifth failure that locks: the log says userLocked true', async () => {
    redis.get.mockResolvedValue(
      JSON.stringify({
        attempts: 4,
        firstAttempt: Date.now() - 1000,
        lastAttempt: Date.now() - 500,
      })
    );
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt('user-1');

    expect(contextOf('Failed to audit a failed attempt')).toMatchObject({
      userLocked: true,
      stateUnavailable: false,
    });
  });

  it('a state that cannot be read: the log says stateUnavailable true', async () => {
    redis.get.mockRejectedValue(new Error('Command timed out'));
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt('user-1');

    expect(contextOf('Failed to audit a failed attempt')).toMatchObject({
      stateUnavailable: true,
    });
  });
});

describe('CRO-5: an unexpected error names the action', () => {
  it('logs action FAILED_LOGIN', async () => {
    ipKey.mockImplementation(() => {
      throw new Error('unexpected');
    });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt('user-1', '203.0.113.7');

    expect(contextOf('Failed to record failed attempt')).toMatchObject({
      action: 'FAILED_LOGIN',
    });
  });
});

describe('TPA-13 (SEC also named it, out of its scope): without Redis, a database write that fails is unknown, not uncounted', () => {
  beforeEach(() => {
    vi.stubEnv('REDIS_URL', '');
  });

  it('answers locked for 60 seconds, and the next isLocked is locked though the database read says nothing', async () => {
    create.mockImplementation(
      async ({ data }: { data: { action: string } }) => {
        if (data.action === 'LOCKOUT_STATE') throw new Error('write refused');
        return {};
      }
    );
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();

    const result = await lockout.recordFailedAttempt('user-1');
    const next = await lockout.isLocked('user-1');

    expect(makeClient).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isLocked: true, attemptsRemaining: 0 });
    expect(next).toMatchObject({ isLocked: true, lockoutDuration: 60_000 });
  });

  it('a write that succeeds still counts down as before', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: false, attemptsRemaining: 4 });
  });
});

describe('CRO-6: the lost audit row logs the address lock from the address', () => {
  it('a fifth failure of the address only: the log says ipLocked true and userLocked false', async () => {
    const fourth = JSON.stringify({
      attempts: 4,
      firstAttempt: Date.now() - 1000,
      lastAttempt: Date.now() - 500,
    });
    redis.get.mockImplementation(async (key: string) =>
      key.startsWith('lockout:ip:') ? fourth : null
    );
    create.mockRejectedValue(new Error('pool exhausted'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt('user-1', '203.0.113.7');

    expect(contextOf('Failed to audit a failed attempt')).toMatchObject({
      userLocked: false,
      ipLocked: true,
    });
  });
});

describe('TPA-15: without Redis, a success clears the failures in the database', () => {
  type Row = { action: string; resourceId: string; details: string };
  let rows: Row[];

  beforeEach(() => {
    vi.stubEnv('REDIS_URL', '');
    rows = [];
    create.mockImplementation(async ({ data }: { data: Row }) => {
      rows.push(data);
      return {};
    });
    findFirst.mockImplementation(
      async ({ where }: { where: { action: string; resourceId: string } }) =>
        [...rows]
          .reverse()
          .find(
            r => r.action === where.action && r.resourceId === where.resourceId
          ) ?? null
    );
  });

  it('four failures, a success, then a failure: one attempt is used, not five', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    for (let i = 0; i < 4; i += 1) await lockout.recordFailedAttempt('user-1');

    await lockout.clearLockout('user-1');
    const result = await lockout.recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: false, attemptsRemaining: 4 });
  });

  it('a clear that cannot be written keeps the count and does not throw', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    for (let i = 0; i < 4; i += 1) await lockout.recordFailedAttempt('user-1');
    create.mockRejectedValueOnce(new Error('write refused'));

    await expect(lockout.clearLockout('user-1')).resolves.toBeUndefined();
    const result = await lockout.recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: true });
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to clear lockout state',
      expect.anything(),
      expect.any(Error)
    );
  });

  it('with REDIS_URL set and no client, a clear writes nothing to the database', async () => {
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    makeClient.mockImplementation(() => {
      throw new Error('Invalid URL');
    });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().clearLockout('user-1', '203.0.113.7');

    expect(create).not.toHaveBeenCalled();
  });
});

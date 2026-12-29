/**
 * Account lockout must not fail open: with Redis configured, Redis is the only store, so when it cannot be read (or a
 * write of the key just failed) the state is unknown and the account is treated as locked for 60 seconds, without
 * asking the database (it may not know a lock that Redis holds). The database path is for a deployment without Redis
 * (see account-lockout-no-redis.test.ts). When the database fails as well the account is locked too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findFirst, create, redis, createRedisClient } = vi.hoisted(() => {
  const redis = { get: vi.fn(), setex: vi.fn(), del: vi.fn(), on: vi.fn() };
  return {
    findFirst: vi.fn(),
    create: vi.fn(async () => ({})),
    redis,
    createRedisClient: vi.fn(() => redis),
  };
});

vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { auditLog: { findFirst, create } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const lockedState = () => ({
  attempts: 5,
  firstAttempt: Date.now() - 1000,
  lastAttempt: Date.now(),
  lockedUntil: Date.now() + 10 * 60 * 1000,
});

describe('AccountLockout when Redis fails', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    redis.get
      .mockReset()
      .mockRejectedValue(
        new Error(
          "Stream isn't writeable and enableOfflineQueue options is false"
        )
      );
    redis.setex
      .mockReset()
      .mockRejectedValue(new Error('Connection is closed.'));
    findFirst.mockReset();
    create.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates the Redis client fail-fast', async () => {
    await import('@/app/lib/auth/accountLockout');
    expect(createRedisClient).toHaveBeenCalledWith(
      expect.objectContaining({
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      })
    );
  });

  it('keeps reporting a locked account as locked without reading the database when Redis get rejects', async () => {
    findFirst.mockResolvedValue({ details: JSON.stringify(lockedState()) });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().isLocked('user-1', '203.0.113.9');

    expect(redis.get).toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(result.isLocked).toBe(true);
    expect(result.reason).toBe('both');
    expect(result.lockoutDuration).toBe(60_000);
  });

  it('reports locked when Redis fails even though the database has no locked state', async () => {
    findFirst.mockResolvedValue(null);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await expect(
      new AccountLockout().isLocked('user-1')
    ).resolves.toMatchObject({ isLocked: true, lockoutDuration: 60_000 });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('fails closed (locked) when both Redis and the database fail', async () => {
    findFirst.mockRejectedValue(new Error('P1001 database unreachable'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().isLocked('user-1');

    expect(result.isLocked).toBe(true);
    expect(result.reason).toBe('user');
    expect(result.lockoutDuration).toBeGreaterThan(0);
  });

  it('does not write the lockout state to the database when the Redis write rejects, audits the attempt, and reports the key as unknown', async () => {
    findFirst.mockResolvedValue(null);
    redis.get.mockResolvedValue(null); // reads work, only the write fails
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();

    await lockout.recordFailedAttempt('user-1');

    const actions = create.mock.calls.map(
      ([arg]) => (arg as { data: { action: string } }).data.action
    );
    expect(actions).not.toContain('LOCKOUT_STATE');
    expect(actions).toContain('FAILED_LOGIN');
    // The same key right after: a read would say "no state", but the write that failed is remembered
    await expect(lockout.isLocked('user-1')).resolves.toMatchObject({
      isLocked: true,
      lockoutDuration: 60_000,
    });
  });
});

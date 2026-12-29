/**
 * Without Redis (no REDIS_URL, so no client is made) the lockout state is in the database (AuditLog): the database
 * path is the store, not a fallback. These are the assertions the Redis-configured tests used to hold for the database
 * path (account-lockout-store-failure.test.ts: with Redis configured the database is not consulted).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findFirst, create, createRedisClient } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  create: vi.fn(async () => ({})),
  createRedisClient: vi.fn(),
}));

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

describe('AccountLockout without Redis', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', '');
    createRedisClient.mockReset();
    findFirst.mockReset();
    create.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('makes no Redis client', async () => {
    await import('@/app/lib/auth/accountLockout');
    expect(createRedisClient).not.toHaveBeenCalled();
  });

  it('reports a locked account as locked by reading the database', async () => {
    findFirst.mockResolvedValue({ details: JSON.stringify(lockedState()) });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().isLocked('user-1', '203.0.113.9');

    expect(findFirst).toHaveBeenCalled();
    expect(result.isLocked).toBe(true);
    expect(result.reason).toBe('both');
  });

  it('reports not locked when the database has no locked state', async () => {
    findFirst.mockResolvedValue(null);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await expect(
      new AccountLockout().isLocked('user-1')
    ).resolves.toMatchObject({ isLocked: false });
  });

  it('fails closed (locked) when the database fails', async () => {
    findFirst.mockRejectedValue(new Error('P1001 database unreachable'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().isLocked('user-1');

    expect(result.isLocked).toBe(true);
    expect(result.lockoutDuration).toBeGreaterThan(0);
  });

  it('writes a failed attempt to the database as LOCKOUT_STATE', async () => {
    findFirst.mockResolvedValue(null);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().recordFailedAttempt('user-1');

    const actions = create.mock.calls.map(
      ([arg]) => (arg as { data: { action: string } }).data.action
    );
    expect(actions).toContain('LOCKOUT_STATE');
    expect(actions).toContain('FAILED_LOGIN');
  });
});

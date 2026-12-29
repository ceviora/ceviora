/**
 * Redis can answer reads and refuse writes (`noeviction` at maxmemory, `stop-writes-on-bgsave-error`). A read then says
 * "no state" while the attempts that were not stored add up, so a key whose write failed is reported as unknown
 * (locked) for 60 seconds, from memory; the attempt is still audited, and the answer to the caller is "locked".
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

const auditDetails = () =>
  create.mock.calls
    .map(
      ([arg]) => (arg as { data: { action: string; details?: string } }).data
    )
    .filter(data => data.action === 'FAILED_LOGIN')
    .map(data => JSON.parse(data.details ?? '{}'));

describe('AccountLockout when Redis reads but does not write', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    redis.get.mockReset().mockResolvedValue(null);
    redis.setex
      .mockReset()
      .mockRejectedValue(
        new Error('MISCONF Redis is configured to save RDB snapshots')
      );
    findFirst.mockReset().mockResolvedValue(null);
    create.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('reports the attempt as locked, audits it with stateUnavailable, and does not write the state to the database', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result).toMatchObject({
      isLocked: true,
      attemptsRemaining: 0,
      lockoutDuration: 60_000,
    });
    expect(auditDetails()).toHaveLength(1);
    expect(auditDetails()[0]).toMatchObject({ stateUnavailable: true });
    const actions = create.mock.calls.map(
      ([arg]) => (arg as { data: { action: string } }).data.action
    );
    expect(actions).not.toContain('LOCKOUT_STATE');
  });

  it('does not add stateUnavailable to the audit of an attempt that was stored', async () => {
    redis.setex.mockReset().mockResolvedValue('OK');
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result.isLocked).toBe(false);
    expect(auditDetails()[0]).not.toHaveProperty('stateUnavailable');
  });

  it('keeps the key unknown for 60 seconds, then reads Redis again', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    await lockout.recordFailedAttempt('user-1');
    redis.get.mockClear();

    await vi.advanceTimersByTimeAsync(59_000);
    await expect(lockout.isLocked('user-1')).resolves.toMatchObject({
      isLocked: true,
      lockoutDuration: 60_000,
    });
    expect(redis.get).not.toHaveBeenCalled(); // answered from the memory of the failed write

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(lockout.isLocked('user-1')).resolves.toMatchObject({
      isLocked: false,
    });
    expect(redis.get).toHaveBeenCalled();
  });

  it('does not mark another key', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    await lockout.recordFailedAttempt('user-1');

    await expect(lockout.isLocked('user-2')).resolves.toMatchObject({
      isLocked: false,
    });
  });

  it('is bounded: past 10,000 keys the oldest is forgotten, the newest is kept', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    for (let i = 0; i < 10_010; i++) {
      await lockout.recordFailedAttempt(`user-${i}`);
    }

    await expect(lockout.isLocked('user-0')).resolves.toMatchObject({
      isLocked: false,
    });
    await expect(lockout.isLocked('user-10009')).resolves.toMatchObject({
      isLocked: true,
    });
  }, 60000);
});

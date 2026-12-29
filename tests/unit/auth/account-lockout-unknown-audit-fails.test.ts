/**
 * #415 TPA-7 (R3): when the lockout state is unknown (Redis cannot be read) and writing the FAILED_LOGIN audit row fails
 * as well, recordFailedAttempt still answers "locked" (60 seconds, nothing left), not "not locked, 5 left".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { create, redis, createRedisClient } = vi.hoisted(() => {
  const redis = { get: vi.fn(), setex: vi.fn(), del: vi.fn(), on: vi.fn() };
  return {
    create: vi.fn(),
    redis,
    createRedisClient: vi.fn(() => redis),
  };
});

vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { auditLog: { findFirst: vi.fn(), create } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('AccountLockout: unknown state and a failing audit write', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    redis.get.mockReset().mockRejectedValue(new Error('Command timed out'));
    redis.setex.mockReset().mockResolvedValue('OK');
    create.mockReset().mockRejectedValue(new Error('pool exhausted'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answers locked for 60 seconds with nothing left', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(create).toHaveBeenCalled();
    expect(result).toEqual({
      isLocked: true,
      attemptsRemaining: 0,
      lockoutDuration: 60_000,
    });
  });

  it('a known state with a failing audit write still answers as before (not locked)', async () => {
    redis.get.mockReset().mockResolvedValue(null);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    const result = await new AccountLockout().recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: false });
  });
});

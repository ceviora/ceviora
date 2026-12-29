/**
 * Clearing the account lockout without Redis (follow-ups of #425):
 * - TPA-16 / CRO-9: a cleared state (no attempts) is read as no state, so the window of the failures that follow starts
 *   at the first of them, as after a Redis `del`, not at the time of the success.
 * - TPA-17: a clear that cannot be written stops there (the next key is not written) and is not logged as cleared.
 * - SEC-1: a row with no attempts but a lock is still a lock (only a row without a lock is read as cleared).
 * - CRO-11: the rows of a clear carry the user and the address in their columns, like the rows of a failure.
 * The database round trip (the cleared row read back as the newest) is in tests/integration/auth/account-lockout.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { create, findFirst, logger } = vi.hoisted(() => ({
  create: vi.fn(),
  findFirst: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/app/lib/prisma', () => ({
  prisma: { auditLog: { findFirst, create } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ authLogger: logger }));

type Row = {
  action: string;
  resourceId: string;
  details: string;
  userId?: string;
  ipAddress?: string;
};
let rows: Row[];

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T00:00:00Z'));
  vi.stubEnv('REDIS_URL', '');
  rows = [];
  create.mockReset().mockImplementation(async ({ data }: { data: Row }) => {
    rows.push(data);
    return {};
  });
  findFirst
    .mockReset()
    .mockImplementation(
      async ({ where }: { where: { action: string; resourceId: string } }) =>
        [...rows]
          .reverse()
          .find(
            r => r.action === where.action && r.resourceId === where.resourceId
          ) ?? null
    );
  for (const fn of Object.values(logger)) fn.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const HOUR = 60 * 60 * 1000;

describe('TPA-16: a cleared state starts no window', () => {
  it('cleared, then four failures just before a day and a fifth just after: the fifth locks', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    await lockout.clearLockout('user-1');

    vi.advanceTimersByTime(23 * HOUR + 50 * 60 * 1000);
    for (let i = 0; i < 4; i += 1) await lockout.recordFailedAttempt('user-1');
    vi.advanceTimersByTime(11 * 60 * 1000);
    const fifth = await lockout.recordFailedAttempt('user-1');

    expect(fifth).toMatchObject({ isLocked: true, attemptsRemaining: 0 });
  });

  it('a first failure after a clear uses one attempt', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    await lockout.clearLockout('user-1');

    const result = await lockout.recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: false, attemptsRemaining: 4 });
  });
});

describe('TPA-17: a clear that cannot be written', () => {
  it('stops at the first key: the address is not written and nothing is logged as cleared', async () => {
    create.mockRejectedValueOnce(new Error('write refused'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().clearLockout('user-1', '203.0.113.7');

    expect(create).toHaveBeenCalledTimes(1);
    expect(logger.debug).not.toHaveBeenCalledWith(
      'Lockout state cleared',
      expect.anything()
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to clear lockout state',
      expect.anything(),
      expect.any(Error)
    );
  });

  it('both keys written: two rows and one "cleared" log', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().clearLockout('user-1', '203.0.113.7');

    expect(rows.map(r => r.resourceId)).toEqual([
      'lockout:user:user-1',
      'lockout:ip:203.0.113.7',
    ]);
    expect(logger.debug).toHaveBeenCalledWith(
      'Lockout state cleared',
      expect.anything()
    );
  });
});

describe('SEC-1: a row with no attempts and a lock is not read as cleared', () => {
  it('a failure answers locked and does not write a row that drops the lock', async () => {
    const lockedUntil = Date.now() + 15 * 60 * 1000;
    rows.push({
      action: 'LOCKOUT_STATE',
      resourceId: 'lockout:user:user-1',
      details: JSON.stringify({
        attempts: 0,
        firstAttempt: Date.now(),
        lastAttempt: Date.now(),
        lockedUntil,
      }),
    });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();

    const result = await lockout.recordFailedAttempt('user-1');

    expect(result).toMatchObject({ isLocked: true, attemptsRemaining: 0 });
    expect(await lockout.isLocked('user-1')).toMatchObject({ isLocked: true });
  });
});

describe('CRO-11: the columns of a cleared row', () => {
  it('the user row has userId, the address row has the address key', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    await new AccountLockout().clearLockout('user-1', '203.0.113.7');

    expect(rows).toMatchObject([
      {
        resourceId: 'lockout:user:user-1',
        userId: 'user-1',
        ipAddress: undefined,
      },
      {
        resourceId: 'lockout:ip:203.0.113.7',
        userId: undefined,
        ipAddress: '203.0.113.7',
      },
    ]);
  });
});

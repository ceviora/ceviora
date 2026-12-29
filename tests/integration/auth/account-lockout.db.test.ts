// @vitest-environment node
/**
 * The account lockout without Redis, against PostgreSQL (#425 TPA-18 / CRO-8): the state is the newest LOCKOUT_STATE
 * row of a key, read by `createdAt desc` within `resetAfter`. A success writes a row with no attempts, and the next read
 * takes it as the newest, so the failures before it no longer count. The key is the one the password change uses
 * (`pwchange:<user id>` on the address side, app/api/user/profile/route.ts). Each test has its own key, and the writes
 * are 2 ms apart (`createdAt` has millisecond precision; fix/lockout-followups-2 TPA-20 / CRO-10).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/account-lockout.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('account lockout on the database path', () => {
  let db: PrismaClient;
  let lockout: import('@/app/lib/auth/accountLockout').AccountLockout;
  const run = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const keys: string[] = [];
  const newKey = () => {
    const key = `pwchange:it-${run}-${keys.length}`;
    keys.push(key);
    return key;
  };
  const apart = () => new Promise(resolve => setTimeout(resolve, 2));
  const fail = async (key: string, times: number) => {
    for (let i = 0; i < times; i += 1) {
      await lockout.recordFailedAttempt(undefined, key);
      await apart();
    }
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 2 });
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    lockout = new AccountLockout();
  });
  afterAll(async () => {
    if (db) {
      await db.auditLog.deleteMany({
        where: {
          OR: keys.flatMap(key => [
            { resourceId: `lockout:ip:${key}` },
            { resourceId: `ip:${key}` },
          ]),
        },
      });
      await db.$disconnect();
    }
  });

  it('four failures, a success, then a failure: the cleared row is read as the newest and one attempt is used', async () => {
    const key = newKey();
    await fail(key, 4);
    expect(await lockout.isLocked(undefined, key)).toMatchObject({
      isLocked: false,
    });

    await lockout.clearLockout(undefined, key);
    await apart();
    const states = await db.auditLog.findMany({
      where: { action: 'LOCKOUT_STATE', resourceId: `lockout:ip:${key}` },
      orderBy: { createdAt: 'desc' },
    });
    expect(JSON.parse(states[0]!.details as string)).toMatchObject({
      attempts: 0,
    });

    const next = await lockout.recordFailedAttempt(undefined, key);
    expect(next).toMatchObject({ isLocked: false, attemptsRemaining: 4 });
  });

  it('five failures lock the key, read back from the database', async () => {
    const key = newKey();
    await fail(key, 5);

    expect(await lockout.isLocked(undefined, key)).toMatchObject({
      isLocked: true,
      reason: 'ip',
    });
  });
});

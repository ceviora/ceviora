// @vitest-environment node
/**
 * `deleteInBatches` against PostgreSQL: one batch never deletes more than its limit (the planner may re-run a plain
 * `id IN (SELECT ... LIMIT)` subquery inside a DELETE and take more rows), through both users of the helper.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/audit/delete-in-batches.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { deleteInBatches } from '@/app/lib/db/delete-in-batches';
import { pruneUserNotifications } from '@/app/lib/notifications/retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const OLD = new Date('2020-01-01T00:00:00Z');
const RES = `dib-${Date.now()}`;

describe.skipIf(!url)('deleteInBatches', () => {
  let db: PrismaClient;
  let userId: string;
  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    userId = (
      await db.user.create({
        data: { email: `${RES}@example.test`, passwordHash: 'x', name: RES },
      })
    ).id;
  });
  afterAll(async () => {
    if (db) {
      await db.auditLog.deleteMany({ where: { resource: RES } });
      await db.userNotification.deleteMany({ where: { userId } });
      await db.user.delete({ where: { id: userId } });
      await db.$disconnect();
    }
  });

  it('audit_logs: a batch of 10 deletes 10, however often it runs', async () => {
    for (let round = 0; round < 5; round++) {
      await db.auditLog.createMany({
        data: Array.from({ length: 40 }, () => ({
          action: 'X',
          resource: RES,
          createdAt: OLD,
        })),
      });
      const result = await deleteInBatches(db, {
        table: 'audit_logs',
        expired: alias =>
          Prisma.sql`(${Prisma.raw(alias)}.resource = ${RES} AND ${Prisma.raw(alias)}."createdAt" < ${new Date('2021-01-01')})`,
        batchSize: 10,
        maxBatches: 1,
        label: 'test',
      });
      expect(result).toEqual({ deleted: 10, truncated: true });
      await db.auditLog.deleteMany({ where: { resource: RES } });
    }
  });

  it('user_notifications: the notification retention deletes in limited batches too', async () => {
    await db.userNotification.createMany({
      data: Array.from({ length: 25 }, (_, i) => ({
        userId,
        type: 'test',
        title: 't',
        body: 'b',
        dedupeKey: `${RES}-${i}`,
        createdAt: OLD,
      })) as never,
    });
    const first = await pruneUserNotifications(db, {
      batchSize: 10,
      maxBatches: 2,
    });
    expect(first).toEqual({ deleted: 20, truncated: true });
    const second = await pruneUserNotifications(db, { batchSize: 10 });
    expect(second.truncated).toBe(false);
    expect(await db.userNotification.count({ where: { userId } })).toBe(0);
  });

  it('refuses a table name that is not a plain identifier', async () => {
    await expect(
      deleteInBatches(db, {
        table: 'audit_logs; DROP TABLE users',
        expired: () => Prisma.sql`TRUE`,
        label: 'x',
      })
    ).rejects.toThrow('invalid table name');
  });
});

// @vitest-environment node
/**
 * PTL-8' (stage 1): the UserNotification table against a real PostgreSQL.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/un_schema \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/user-notification.db.test.ts
 *
 * The schema must already be applied (`prisma db push`) to a throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

describe.skipIf(!url)('UserNotification (PTL-8 stage 1)', () => {
  let db: PrismaClient;
  const stamp = Date.now();
  const userIds: string[] = [];

  const newUser = async (label: string) => {
    const user = await db.user.create({
      data: {
        email: `un-${label}-${stamp}-${randomUUID()}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  const row = (userId: string, dedupeKey: string) => ({
    userId,
    type: 'supply_chain.submission.suspicious',
    severity: 'HIGH' as const,
    title: 'Suspicious submission',
    body: 'A submission was flagged.',
    link: '/dashboard/supply-chain/projects/p1',
    dedupeKey,
  });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
  });

  afterAll(async () => {
    if (db) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.$disconnect();
    }
  });

  it('stores one row per (userId, dedupeKey) with createMany skipDuplicates', async () => {
    const a = await newUser('dedupe-a');
    const b = await newUser('dedupe-b');
    const first = await db.userNotification.createMany({
      data: [row(a, 'audit-1'), row(b, 'audit-1')],
      skipDuplicates: true,
    });
    expect(first.count).toBe(2);

    // A retried job writes the same keys again, plus one new key.
    const retry = await db.userNotification.createMany({
      data: [row(a, 'audit-1'), row(b, 'audit-1'), row(a, 'audit-2')],
      skipDuplicates: true,
    });
    expect(retry.count).toBe(1);
    expect(await db.userNotification.count({ where: { userId: a } })).toBe(2);
    expect(await db.userNotification.count({ where: { userId: b } })).toBe(1);

    // The same key under another type is a different notification.
    const otherType = await db.userNotification.createMany({
      data: [{ ...row(a, 'audit-1'), type: 'supply_chain.other.event' }],
      skipDuplicates: true,
    });
    expect(otherType.count).toBe(1);

    // Without skipDuplicates the unique constraint rejects it.
    await expect(
      db.userNotification.create({ data: row(a, 'audit-1') })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('applies defaults and the column length limits', async () => {
    const u = await newUser('limits');
    const created = await db.userNotification.create({
      data: {
        userId: u,
        type: 'x',
        title: 't',
        body: 'b',
        dedupeKey: 'k',
      },
    });
    expect(created.severity).toBe('INFO');
    expect(created.readAt).toBeNull();
    expect(created.link).toBeNull();

    await expect(
      db.userNotification.create({
        data: { ...row(u, 'too-long'), link: '/' + 'a'.repeat(512) },
      })
    ).rejects.toMatchObject({ code: 'P2000' });
    await expect(
      db.userNotification.create({
        data: { ...row(u, 'too-long-key'), dedupeKey: 'k'.repeat(256) },
      })
    ).rejects.toThrow();
  });

  it('deletes the notifications together with the user', async () => {
    const u = await newUser('cascade');
    const other = await newUser('cascade-other');
    await db.userNotification.createMany({
      data: [row(u, 'c1'), row(u, 'c2'), row(other, 'c1')],
    });
    await db.user.delete({ where: { id: u } });
    expect(await db.userNotification.count({ where: { userId: u } })).toBe(0);
    expect(await db.userNotification.count({ where: { userId: other } })).toBe(
      1
    );
  });

  describe('unread count / list use the index', () => {
    let target: string;

    beforeAll(async () => {
      target = await newUser('explain');
      const others = await Promise.all(
        [1, 2, 3, 4].map(i => newUser(`explain-o${i}`))
      );
      const now = Date.now();
      const rows: ReturnType<typeof row>[] = [];
      const all = [target, ...others];
      for (const userId of all) {
        for (let i = 0; i < 1500; i += 1) {
          rows.push({
            ...row(userId, `e-${i}`),
            // createdAt / readAt are set below via createMany data
          });
        }
      }
      // Insert in chunks: ~80% read, ~20% unread, spread over time.
      const chunk = 1000;
      for (let i = 0; i < rows.length; i += chunk) {
        await db.userNotification.createMany({
          data: rows.slice(i, i + chunk).map((r, j) => {
            const n = i + j;
            return {
              ...r,
              createdAt: new Date(now - n * 60_000),
              readAt: n % 5 === 0 ? null : new Date(now - n * 30_000),
            };
          }),
        });
      }
      await db.$executeRawUnsafe('ANALYZE user_notifications');
    }, 60_000);

    const explain = async (sql: string, seqscanOff: boolean) =>
      db.$transaction(async tx => {
        if (seqscanOff)
          await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
        const plan = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
          `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
          target
        );
        const text = plan.map(p => p['QUERY PLAN']).join('\n');
        return text;
      });

    it('counts unread with the (userId, readAt, createdAt) index', async () => {
      const plan = await explain(
        'SELECT count(*) FROM user_notifications WHERE "userId" = $1 AND "readAt" IS NULL',
        true
      );
      expect(plan).toContain('user_notifications_userId_readAt_createdAt_idx');
      expect(plan).not.toContain('Seq Scan');
    });

    it('lists unread newest first from an index (no Seq Scan)', async () => {
      const plan = await explain(
        'SELECT id FROM user_notifications WHERE "userId" = $1 AND "readAt" IS NULL ORDER BY "createdAt" DESC LIMIT 20',
        true
      );
      // The planner may use any of the three indexes here (the (userId, createdAt) ones with a filter when unread rows are common).
      expect(plan).toMatch(
        /user_notifications_userId_(readAt_)?createdAt_(id_)?idx/
      );
      expect(plan).not.toContain('Seq Scan');
    });

    it('lists all newest first with the (userId, createdAt) index and no Sort node', async () => {
      const plan = await explain(
        'SELECT id FROM user_notifications WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 20',
        true
      );
      // Two indexes start with (userId, createdAt DESC); after a vacuum the (…, id DESC) one wins as an Index Only Scan.
      expect(plan).toMatch(/user_notifications_userId_createdAt_(id_)?idx/);
      expect(plan).not.toMatch(/\bSort\b/);
    });
  });
});

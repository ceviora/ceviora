// @vitest-environment node
/**
 * The first save of a Slack / webhook row creates it with the values that were sent: the row is inserted (so that it
 * can be locked) before the merge, and a non-empty severity filter goes through the `::"Severity"[]` cast of that
 * insert.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://ceviora_app:pw@127.0.0.1:39778/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/notification-preference-first-row.db.test.ts
 *
 * The schema must already be applied (`prisma db push`) to a throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

describe.skipIf(!url)('savePreference: the first row (real PostgreSQL)', () => {
  let db: PrismaClient;
  let save: typeof import('@/app/lib/notifications/preference-write').savePreference;
  const userIds: string[] = [];

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    ({ savePreference: save } =
      await import('@/app/lib/notifications/preference-write'));
  });

  afterAll(async () => {
    if (!db) return;
    await db.notificationSetting.deleteMany({
      where: { userId: { in: userIds } },
    });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  const newUser = async () => {
    const user = await db.user.create({
      data: {
        email: `pfr-${Date.now()}-${randomUUID()}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(user.id);
    return user.id;
  };

  it.each([
    ['WEBHOOK', ['HIGH'], { method: 'POST' }],
    ['WEBHOOK', ['CRITICAL', 'HIGH'], { method: 'POST' }],
    ['SLACK', ['CRITICAL'], { channel: '#alerts' }],
  ] as const)(
    'a first %s save with severityFilter %j keeps it and isEnabled',
    async (channel, severityFilter, settings) => {
      const userId = await newUser();
      await save(db as never, userId, {
        channel,
        isEnabled: true,
        severityFilter: [...severityFilter],
        settings,
      } as never);
      const row = await db.notificationSetting.findUniqueOrThrow({
        where: { userId_channel: { userId, channel } },
      });
      expect(row.isEnabled).toBe(true);
      expect([...row.severityFilter].sort()).toEqual(
        [...severityFilter].sort()
      );
      expect(row.settings).toMatchObject(settings);
    }
  );
});

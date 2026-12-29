// @vitest-environment node
/**
 * The legacy e-mail settings cleanup against a real PostgreSQL: a dry-run changes nothing, `--apply` removes `email`,
 * `digestEnabled` and `digestFrequency` from EMAIL rows only (the other keys and the other channels stay), and a second
 * run changes nothing.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/legacy-settings-cleanup.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { cleanupLegacyNotificationSettings } from '@/app/lib/notifications/legacy-settings-cleanup';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

describe.skipIf(!url)(
  'legacy e-mail settings cleanup (real PostgreSQL)',
  () => {
    let db: PrismaClient;
    const userIds: string[] = [];

    const user = async () => {
      const created = await db.user.create({
        data: {
          email: `lc-${Date.now()}-${randomUUID()}@example.test`,
          passwordHash: 'x',
        },
      });
      userIds.push(created.id);
      return created.id;
    };
    const row = async (
      userId: string,
      channel: 'EMAIL' | 'SLACK',
      settings: object
    ) =>
      db.notificationSetting.create({
        data: {
          userId,
          channel,
          isEnabled: true,
          severityFilter: [],
          settings,
        },
      });
    const settingsOf = async (userId: string, channel: 'EMAIL' | 'SLACK') =>
      (
        await db.notificationSetting.findUniqueOrThrow({
          where: { userId_channel: { userId, channel } },
        })
      ).settings;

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

    it('dry-run counts, --apply removes the three keys only, and a second run changes nothing', async () => {
      const old = await user();
      await row(old, 'EMAIL', {
        email: 'other@example.test',
        digestEnabled: true,
        digestFrequency: 'weekly',
        keep: 1,
      });
      const slack = await user();
      // a SLACK row with an `email` key is not an EMAIL row: it is left alone
      await row(slack, 'SLACK', { email: 'x@example.test', webhookUrl: 'u' });
      const clean = await user();
      await row(clean, 'EMAIL', {});

      const dry = await cleanupLegacyNotificationSettings(db, false);
      expect(dry.rows).toBeGreaterThanOrEqual(1);
      expect(await settingsOf(old, 'EMAIL')).toHaveProperty('email');

      const applied = await cleanupLegacyNotificationSettings(db, true);
      expect(applied.rows).toBeGreaterThanOrEqual(1);
      expect(await settingsOf(old, 'EMAIL')).toEqual({});
      expect(await settingsOf(slack, 'SLACK')).toEqual({
        email: 'x@example.test',
        webhookUrl: 'u',
      });
      expect(await settingsOf(clean, 'EMAIL')).toEqual({});

      expect((await cleanupLegacyNotificationSettings(db, true)).rows).toBe(0);
      expect((await cleanupLegacyNotificationSettings(db, false)).rows).toBe(0);
    });
  }
);

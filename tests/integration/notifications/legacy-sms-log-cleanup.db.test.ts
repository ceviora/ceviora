// @vitest-environment node
/**
 * The legacy cleanup of `notification_logs` against a real PostgreSQL: the rows of the SMS channel (older versions
 * wrote the recipient phone number there) are deleted, the SLACK and EMAIL rows stay, a dry-run changes nothing and a
 * second run finds 0.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/legacy-sms-log-cleanup.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { cleanupLegacyNotificationSettings } from '@/app/lib/notifications/legacy-settings-cleanup';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
type Channel = 'EMAIL' | 'SLACK' | 'SMS';

describe.skipIf(!url)(
  'legacy SMS delivery log cleanup (real PostgreSQL)',
  () => {
    let db: PrismaClient;
    const userIds: string[] = [];

    /** A user with one setting row of the channel and one log row of it; returns the log id */
    const logRow = async (channel: Channel, recipient: string) => {
      const user = await db.user.create({
        data: {
          email: `lsl-${Date.now()}-${randomUUID()}@example.test`,
          passwordHash: 'x',
        },
      });
      userIds.push(user.id);
      const setting = await db.notificationSetting.create({
        data: {
          userId: user.id,
          channel,
          isEnabled: true,
          severityFilter: [],
          settings: {},
        },
      });
      const log = await db.notificationLog.create({
        data: { settingId: setting.id, channel, recipient, content: 'x' },
      });
      return log.id;
    };
    const exists = async (id: string) =>
      (await db.notificationLog.count({ where: { id } })) === 1;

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

    it('removes the SMS log rows, keeps the SLACK and EMAIL ones, and a second run finds 0', async () => {
      const sms = await logRow('SMS', '+819012345678');
      const slack = await logRow('SLACK', 'https://hooks.slack.com/…abcd');
      const email = await logRow('EMAIL', 'someone@example.test');

      const dry = await cleanupLegacyNotificationSettings(db, false);
      expect(dry.smsLogRows).toBeGreaterThanOrEqual(1);
      expect(await exists(sms)).toBe(true);

      const applied = await cleanupLegacyNotificationSettings(db, true);
      expect(applied.smsLogRows).toBeGreaterThanOrEqual(1);
      expect(await exists(sms)).toBe(false);
      expect(await exists(slack)).toBe(true);
      expect(await exists(email)).toBe(true);

      expect(
        (await cleanupLegacyNotificationSettings(db, true)).smsLogRows
      ).toBe(0);
      expect(
        (await cleanupLegacyNotificationSettings(db, false)).smsLogRows
      ).toBe(0);
      expect(await exists(slack)).toBe(true);
    });
  }
);

// @vitest-environment node
/**
 * The legacy settings cleanup of the SMS and IN_APP rows against a real PostgreSQL: these channels have no settings,
 * so the whole `settings` ends as `{}` (known keys, unknown keys, nested keys, and a value that is not an object: a
 * JSON null, an array, a string), every other channel stays, the counts are reported apart, and a second run changes
 * nothing.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/legacy-settings-cleanup-sms-inapp.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { cleanupLegacyNotificationSettings } from '@/app/lib/notifications/legacy-settings-cleanup';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
type Channel = 'EMAIL' | 'SLACK' | 'SMS' | 'IN_APP';

describe.skipIf(!url)(
  'legacy SMS and IN_APP settings cleanup (real PostgreSQL)',
  () => {
    let db: PrismaClient;
    const userIds: string[] = [];

    const row = async (channel: Channel, settings: unknown) => {
      const user = await db.user.create({
        data: {
          email: `lcsi-${Date.now()}-${randomUUID()}@example.test`,
          passwordHash: 'x',
        },
      });
      userIds.push(user.id);
      await db.notificationSetting.create({
        data: {
          userId: user.id,
          channel,
          isEnabled: true,
          severityFilter: [],
          // a JSON null is not a SQL NULL: Prisma needs the marker
          settings:
            settings === null
              ? Prisma.JsonNull
              : (settings as Prisma.InputJsonValue),
        },
      });
      return user.id;
    };
    const settingsOf = async (userId: string, channel: Channel) =>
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

    it('empties the whole settings of SMS and IN_APP rows, leaves other channels, and reports the counts apart', async () => {
      const sms = await row('SMS', {
        phoneNumber: '+819012345678',
        provider: 'twilio',
        keep: 1,
      });
      const inApp = await row('IN_APP', {
        desktopNotifications: true,
        soundEnabled: true,
        badgeEnabled: false,
        showPopups: true,
        playSound: true,
        keep: 2,
      });
      const slack = await row('SLACK', {
        webhookUrl: 'u',
        phoneNumber: 'untouched',
      });
      const cleanSms = await row('SMS', {});

      const dry = await cleanupLegacyNotificationSettings(db, false);
      expect(dry.smsRows).toBeGreaterThanOrEqual(1);
      expect(dry.inAppRows).toBeGreaterThanOrEqual(1);
      expect(await settingsOf(sms, 'SMS')).toHaveProperty('phoneNumber');

      const applied = await cleanupLegacyNotificationSettings(db, true);
      expect(applied.smsRows).toBeGreaterThanOrEqual(1);
      expect(applied.inAppRows).toBeGreaterThanOrEqual(1);
      expect(await settingsOf(sms, 'SMS')).toEqual({});
      expect(await settingsOf(inApp, 'IN_APP')).toEqual({});
      // another channel's `phoneNumber` is not this cleanup's to remove
      expect(await settingsOf(slack, 'SLACK')).toEqual({
        webhookUrl: 'u',
        phoneNumber: 'untouched',
      });
      expect(await settingsOf(cleanSms, 'SMS')).toEqual({});

      const zero = {
        rows: 0,
        slackRows: 0,
        smsRows: 0,
        inAppRows: 0,
        smsLogRows: 0,
      };
      expect(await cleanupLegacyNotificationSettings(db, true)).toEqual(zero);
      expect(await cleanupLegacyNotificationSettings(db, false)).toEqual(zero);
    });

    it.each([
      ['an unknown key', { somethingNew: 'x' }],
      ['a nested key', { a: { b: { phoneNumber: '+819012345678' } } }],
      ['a JSON null', null],
      ['an array', [{ phoneNumber: '+819012345678' }]],
      ['a string', '+819012345678'],
      ['a number', 5],
    ])('%s ends as {} in an SMS and in an IN_APP row', async (_name, value) => {
      const sms = await row('SMS', value);
      const inApp = await row('IN_APP', value);
      const slack = await row('SLACK', {
        webhookUrl: 'u',
        extra: value,
      });
      await cleanupLegacyNotificationSettings(db, true);
      expect(await settingsOf(sms, 'SMS')).toEqual({});
      expect(await settingsOf(inApp, 'IN_APP')).toEqual({});
      expect(await settingsOf(slack, 'SLACK')).toEqual({
        webhookUrl: 'u',
        extra: value,
      });
      expect(await cleanupLegacyNotificationSettings(db, false)).toEqual({
        rows: 0,
        slackRows: 0,
        smsRows: 0,
        inAppRows: 0,
        smsLogRows: 0,
      });
    });
  }
);

// @vitest-environment node
/**
 * The legacy settings cleanup of the SLACK rows against a real PostgreSQL: `channel`, `username` and `iconEmoji` go,
 * `webhookUrl` and the other keys stay, the EMAIL and SLACK counts are reported apart, and a second run changes
 * nothing.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/legacy-settings-cleanup-slack.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { cleanupLegacyNotificationSettings } from '@/app/lib/notifications/legacy-settings-cleanup';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

describe.skipIf(!url)('legacy SLACK settings cleanup (real PostgreSQL)', () => {
  let db: PrismaClient;
  const userIds: string[] = [];

  const row = async (channel: 'EMAIL' | 'SLACK', settings: object) => {
    const user = await db.user.create({
      data: {
        email: `lcs-${Date.now()}-${randomUUID()}@example.test`,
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
        settings,
      },
    });
    return user.id;
  };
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

  it('removes channel, username and iconEmoji from SLACK rows, keeps webhookUrl, and reports both channels apart', async () => {
    const slack = await row('SLACK', {
      webhookUrl: 'https://hooks.slack.com/services/T/B/X',
      channel: '#sec',
      username: 'bot',
      iconEmoji: ':lock:',
    });
    const email = await row('EMAIL', { email: 'o@example.test', keep: 1 });
    const clean = await row('SLACK', { webhookUrl: 'u' });

    const dry = await cleanupLegacyNotificationSettings(db, false);
    expect(dry.slackRows).toBeGreaterThanOrEqual(1);
    expect(dry.rows).toBeGreaterThanOrEqual(1);
    expect(await settingsOf(slack, 'SLACK')).toHaveProperty('channel');

    const applied = await cleanupLegacyNotificationSettings(db, true);
    expect(applied.slackRows).toBeGreaterThanOrEqual(1);
    expect(applied.rows).toBeGreaterThanOrEqual(1);
    expect(await settingsOf(slack, 'SLACK')).toEqual({
      webhookUrl: 'https://hooks.slack.com/services/T/B/X',
    });
    expect(await settingsOf(email, 'EMAIL')).toEqual({});
    expect(await settingsOf(clean, 'SLACK')).toEqual({ webhookUrl: 'u' });

    const again = await cleanupLegacyNotificationSettings(db, true);
    expect(again).toEqual({
      rows: 0,
      slackRows: 0,
      smsRows: 0,
      inAppRows: 0,
      smsLogRows: 0,
    });
    expect(await cleanupLegacyNotificationSettings(db, false)).toEqual({
      rows: 0,
      slackRows: 0,
      smsRows: 0,
      inAppRows: 0,
      smsLogRows: 0,
    });
  });
});

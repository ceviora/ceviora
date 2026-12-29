// @vitest-environment node
/**
 * Webhook headers against a real PostgreSQL: a row that still has old headers ends with `{}` after a save that
 * carries settings, and a save without settings does not touch it.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39911/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/notification-webhook-headers.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
const HOOK = 'https://hooks.example.com/notify/one';
const OLD_HEADER = `Bearer ${'cd34'.repeat(4)}`;

describe.skipIf(!url)('webhook headers (real PostgreSQL)', () => {
  let db: PrismaClient;
  let save: typeof import('@/app/lib/notifications/preference-write').savePreference;
  const userIds: string[] = [];

  const rowWithOldHeaders = async () => {
    const user = await db.user.create({
      data: {
        email: `wh-${Date.now()}-${randomUUID()}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(user.id);
    await db.notificationSetting.create({
      data: {
        userId: user.id,
        channel: 'WEBHOOK',
        isEnabled: true,
        severityFilter: [],
        settings: { url: HOOK, headers: { Authorization: OLD_HEADER } },
      },
    });
    return user.id;
  };
  const stored = async (userId: string) =>
    (
      await db.notificationSetting.findUniqueOrThrow({
        where: { userId_channel: { userId, channel: 'WEBHOOK' } },
      })
    ).settings as Record<string, unknown>;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    ({ savePreference: save } =
      await import('@/app/lib/notifications/preference-write'));
  });

  afterAll(async () => {
    if (db) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.$disconnect();
    }
  });

  it('a save with settings empties the old headers and keeps the URL', async () => {
    const user = await rowWithOldHeaders();
    await save(db as never, user, {
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { method: 'POST' },
    } as never);
    const settings = await stored(user);
    expect(settings['headers']).toEqual({});
    expect(settings['url']).toBe(HOOK);
    expect(JSON.stringify(settings)).not.toContain(OLD_HEADER);
  });

  it('a save without settings does not touch the row', async () => {
    const user = await rowWithOldHeaders();
    await save(db as never, user, {
      channel: 'WEBHOOK',
      isEnabled: false,
    } as never);
    const settings = await stored(user);
    expect(settings['headers']).toEqual({ Authorization: OLD_HEADER });
  });

  it('a header value that is sent is not stored', async () => {
    const user = await rowWithOldHeaders();
    await save(db as never, user, {
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { url: HOOK, headers: { Authorization: `${OLD_HEADER}x` } },
    } as never);
    expect(JSON.stringify(await stored(user))).not.toContain(OLD_HEADER);
  });
});

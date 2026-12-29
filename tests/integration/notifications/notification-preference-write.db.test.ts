// @vitest-environment node
/**
 * savePreference against a real PostgreSQL: saves of one (userId, channel) run together, the first save of a row
 * included, and an omitted secret is never lost.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://ceviora_app:pw@127.0.0.1:39778/it_db \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/notification-preference-write.db.test.ts
 *
 * The schema must already be applied (`prisma db push`) to a throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

const URL_B = 'https://hooks.slack.com/services/T000/B000/BBBB';
const URL_A = 'https://hooks.slack.com/services/T000/B000/AAAA';
const HOOK_1 = 'https://hooks.example.com/notify/one';
const HOOK_2 = 'https://hooks.example.com/notify/two';
const ROUNDS = 15;

describe.skipIf(!url)('savePreference (real PostgreSQL)', () => {
  let db: PrismaClient;
  let save: typeof import('@/app/lib/notifications/preference-write').savePreference;
  const stamp = Date.now();
  const userIds: string[] = [];

  const newUser = async (label: string) => {
    const user = await db.user.create({
      data: {
        email: `pw-${label}-${stamp}-${randomUUID()}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(user.id);
    return user.id;
  };
  const stored = async (userId: string, channel: 'SLACK' | 'WEBHOOK') =>
    (
      await db.notificationSetting.findUniqueOrThrow({
        where: { userId_channel: { userId, channel } },
      })
    ).settings as Record<string, unknown>;

  const slack = (settings: Record<string, unknown>) => ({
    channel: 'SLACK' as const,
    isEnabled: true,
    settings,
  });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    ({ savePreference: save } =
      await import('@/app/lib/notifications/preference-write'));
  });

  afterAll(async () => {
    if (db) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.$disconnect();
    }
  });

  it('no row yet: a save with a URL and a save that leaves it out, together, keep the URL', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const user = await newUser(`new-${i}`);
      await Promise.all([
        save(db as never, user, slack({ webhookUrl: URL_B })),
        save(db as never, user, slack({ channel: '#c' })),
      ]);
      const settings = await stored(user, 'SLACK');
      expect(settings['webhookUrl'], `round ${i}`).toBe(URL_B);
    }
  });

  it('no row yet, the save that leaves the URL out is the first to run: the URL still ends up kept', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const user = await newUser(`new2-${i}`);
      await Promise.all([
        save(db as never, user, slack({ channel: '#c' })),
        save(db as never, user, slack({ webhookUrl: URL_B })),
        save(db as never, user, slack({ channel: '#d' })),
      ]);
      expect((await stored(user, 'SLACK'))['webhookUrl'], `round ${i}`).toBe(
        URL_B
      );
    }
  });

  it('an existing row: a stale save that leaves the URL out does not undo a concurrent change', async () => {
    const user = await newUser('existing');
    await save(db as never, user, slack({ webhookUrl: URL_A }));
    for (let i = 0; i < ROUNDS; i++) {
      await Promise.all([
        save(db as never, user, slack({ webhookUrl: URL_B })),
        save(db as never, user, slack({ channel: `#c${i}` })),
      ]);
      expect((await stored(user, 'SLACK'))['webhookUrl'], `round ${i}`).toBe(
        URL_B
      );
      await save(db as never, user, slack({ webhookUrl: URL_A }));
    }
  });

  it('null clears the URL; a left-out URL keeps it', async () => {
    const user = await newUser('null');
    await save(db as never, user, slack({ webhookUrl: URL_A }));
    await save(db as never, user, slack({ channel: '#x' }));
    expect((await stored(user, 'SLACK'))['webhookUrl']).toBe(URL_A);
    await save(db as never, user, slack({ webhookUrl: null }));
    expect((await stored(user, 'SLACK'))['webhookUrl']).toBeNull();
  });

  it('webhook: headers always end as {}, whether the URL changes or not', async () => {
    const user = await newUser('headers');
    const hook = (settings: Record<string, unknown>) => ({
      channel: 'WEBHOOK' as const,
      isEnabled: true,
      settings,
    });
    await save(
      db as never,
      user,
      hook({ url: HOOK_1, headers: { Authorization: 'dummy-value' } })
    );
    await save(db as never, user, hook({ url: HOOK_1 }));
    expect((await stored(user, 'WEBHOOK'))['headers']).toEqual({});
    await save(db as never, user, hook({ url: HOOK_2 }));
    const settings = await stored(user, 'WEBHOOK');
    expect(settings['url']).toBe(HOOK_2);
    expect(settings['headers']).toEqual({});
  });

  it('the first save of a row: the merging and the plain path store the same isEnabled and severityFilter', async () => {
    const a = await newUser('first-a');
    const b = await newUser('first-b');
    await save(db as never, a, {
      channel: 'SLACK',
      isEnabled: false,
      settings: { channel: '#c' },
    } as never);
    await save(db as never, b, { channel: 'SLACK', isEnabled: false } as never);
    const pick = async (id: string) => {
      const row = await db.notificationSetting.findUniqueOrThrow({
        where: { userId_channel: { userId: id, channel: 'SLACK' } },
      });
      return { isEnabled: row.isEnabled, severityFilter: row.severityFilter };
    };
    expect(await pick(a)).toEqual(await pick(b));
    expect(await pick(a)).toEqual({ isEnabled: false, severityFilter: [] });
    await save(db as never, await newUser('first-c'), {
      channel: 'WEBHOOK',
      isEnabled: true,
      severityFilter: ['HIGH'],
      settings: { method: 'POST' },
    } as never);
  });
});

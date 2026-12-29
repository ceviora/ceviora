/** A webhook header value sent in a save is stored nowhere: not in the row, not in the answer */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { savePreference } from '@/app/lib/notifications/preference-write';

// built at run time: a header value is a credential shape
const HEADER = `Bearer ${'ab12'.repeat(4)}`;
const HOOK = 'https://hooks.example.com/notify/one';

const rows = new Map<string, Record<string, unknown>>();
const upsert = vi.fn(async (args: any) => {
  const channel = args.where.userId_channel.channel as string;
  const before = rows.get(channel);
  const next = before
    ? { ...before, ...args.update }
    : { ...args.create, id: 'row', channel };
  rows.set(channel, next);
  return next;
});
const db = {
  notificationSetting: {
    findUnique: vi.fn(
      async (a: any) => rows.get(a.where.userId_channel.channel) ?? null
    ),
    findMany: vi.fn(async () => [...rows.values()]),
    upsert,
  },
  $queryRaw: vi.fn(async () => []),
  $executeRaw: vi.fn(async () => 1),
  $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(db)),
};
vi.mock('@/app/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/app/api/_lib/auth', () => ({
  verifyAuth: vi.fn(),
  verifyAuthWithBearer: async () => ({
    id: 'u1',
    sub: 'u1',
    email: 'a@b.test',
  }),
}));

beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
});

const hook = (settings: unknown) => ({
  channel: 'WEBHOOK' as const,
  isEnabled: true,
  settings,
});

describe('savePreference', () => {
  it('the header value is in no stored row, whatever else is sent', async () => {
    await savePreference(
      db as never,
      'u1',
      hook({ url: HOOK, headers: { Authorization: HEADER } }) as never
    );
    expect(JSON.stringify([...rows.values()])).not.toContain(HEADER);
    expect(rows.get('WEBHOOK')!['settings']).toMatchObject({ headers: {} });
  });

  it('a row that has old headers ends with {} after a save with settings', async () => {
    rows.set('WEBHOOK', {
      channel: 'WEBHOOK',
      settings: { url: HOOK, headers: { Authorization: HEADER } },
    });
    await savePreference(db as never, 'u1', hook({ method: 'POST' }) as never);
    expect(JSON.stringify([...rows.values()])).not.toContain(HEADER);
    expect((rows.get('WEBHOOK')!['settings'] as any).url).toBe(HOOK);
  });
});

describe('POST /api/notifications/preferences', () => {
  it('neither the answer nor the stored row holds the header value', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      new NextRequest('http://localhost:33000/api/notifications/preferences', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          preferences: [
            hook({ url: HOOK, headers: { Authorization: HEADER } }),
          ],
        }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(HEADER);
    expect(JSON.stringify([...rows.values()])).not.toContain(HEADER);
  });
});

/**
 * GET / POST /api/notifications/preferences never return a Slack / webhook URL or a header value, and a save that
 * leaves a secret out keeps the stored one (null clears it).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AuthError } from '@/app/api/_lib/auth/request-auth';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const HOOK = 'https://hooks.example.com/notify/abcdef123456';
const HEADER = 'Bearer dummy-header-value';
const USER = 'u1';

const rows = new Map<string, Record<string, unknown>>();
const emit = vi.fn();
const verify = vi.fn();

const upsert = vi.fn(async (args: any) => {
  const key = args.where.userId_channel.channel as string;
  const before = rows.get(key);
  const next = before
    ? { ...before, ...args.update }
    : { ...args.create, id: 'row' };
  rows.set(key, next);
  return next;
});
const db = {
  notificationSetting: {
    findMany: vi.fn(async () => [...rows.values()]),
    findUnique: vi.fn(
      async (args: any) => rows.get(args.where.userId_channel.channel) ?? null
    ),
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
  verifyAuthWithBearer: (...a: unknown[]) => verify(...a),
}));

const req = (method: string, body?: unknown) =>
  new NextRequest('http://localhost:33000/api/notifications/preferences', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const saveWebhook = (settings: unknown) =>
  req('POST', {
    preferences: [{ channel: 'WEBHOOK', isEnabled: true, settings }],
  });
const saveSlack = (settings: unknown) =>
  req('POST', {
    preferences: [{ channel: 'SLACK', isEnabled: true, settings }],
  });

beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: USER, sub: USER, email: 'a@example.com' });
  (globalThis as { io?: unknown }).io = { to: () => ({ emit }) };
});

const stored = (channel: string) =>
  rows.get(channel)?.['settings'] as Record<string, unknown>;

describe('responses hide the secrets', () => {
  it('POST: the answer and the socket event carry no URL and no header value', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      saveWebhook({
        url: HOOK,
        headers: { Authorization: HEADER },
        method: 'POST',
      })
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(HOOK);
    expect(text).not.toContain('abcdef');
    expect(text).not.toContain(HEADER);
    const body = JSON.parse(text);
    expect(body.preferences[0].settings).toMatchObject({
      urlSet: true,
      urlLast4: '3456',
      headerNames: [],
    });
    const event = JSON.stringify(emit.mock.calls);
    expect(event).toContain('preferences:updated');
    expect(event).not.toContain('abcdef');
    expect(event).not.toContain(HEADER);
    // the secrets are in the database, as before
    expect(stored('WEBHOOK')['url']).toBe(HOOK);
  });

  it('POST (Slack): the answer has no URL', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(saveSlack({ webhookUrl: SLACK }));
    const text = await res.text();
    expect(text).not.toContain('T000');
    expect(text).not.toContain('hooks.slack.com');
    expect(JSON.parse(text).preferences[0].settings.webhookUrlLast4).toBe(
      'XXXX'
    );
  });

  it('GET: saved secrets are masked, unconfigured channels have defaults', async () => {
    rows.set('SLACK', {
      id: 'a',
      userId: USER,
      channel: 'SLACK',
      isEnabled: true,
      settings: { webhookUrl: SLACK, channel: '#sec' },
      severityFilter: [],
    });
    rows.set('WEBHOOK', {
      id: 'b',
      userId: USER,
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { url: HOOK, headers: { Authorization: HEADER } },
      severityFilter: [],
    });
    const { GET } = await import('@/app/api/notifications/preferences/route');
    const res = await GET(req('GET'));
    const text = await res.text();
    for (const secret of [
      'T000',
      'hooks.slack.com',
      'abcdef',
      HEADER,
      'hooks.example.com',
    ])
      expect(text, secret).not.toContain(secret);
    const prefs = JSON.parse(text).preferences as {
      channel: string;
      settings: any;
    }[];
    expect(prefs.find(p => p.channel === 'SLACK')!.settings).toMatchObject({
      webhookUrlSet: true,
      webhookUrlLast4: 'XXXX',
    });
    expect(
      prefs.find(p => p.channel === 'WEBHOOK')!.settings.headerNames
    ).toEqual(['Authorization']);
    expect(prefs.find(p => p.channel === 'SMS')).toBeTruthy();
  });
});

describe('allow-list and locking', () => {
  it('GET: keys that are not public settings never leave, whatever is stored', async () => {
    rows.set('SLACK', {
      id: 'a',
      userId: USER,
      channel: 'SLACK',
      isEnabled: true,
      settings: { webhookUrl: SLACK, stray: 'dummy-stray-value', url: HOOK },
      severityFilter: [],
    });
    const { GET } = await import('@/app/api/notifications/preferences/route');
    const text = await (await GET(req('GET'))).text();
    expect(text).not.toContain('dummy-stray-value');
    expect(text).not.toContain(HOOK);
    expect(text).not.toContain('T000');
  });

  it('a merging save locks the stored row (SELECT ... FOR UPDATE) before it reads it', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    await POST(saveSlack({ webhookUrl: SLACK }));
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    const strings = (db.$queryRaw.mock.calls[0] as unknown as [string[]])[0];
    expect(strings.join('?')).toMatch(/FOR UPDATE/);
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.notificationSetting.findUnique.mock.invocationCallOrder[0]!
    );
  });

  it('a save of another channel does not open a transaction', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    await POST(
      req('POST', { preferences: [{ channel: 'EMAIL', isEnabled: true }] })
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('a save that leaves a secret out keeps the stored one', () => {
  it('Slack: no webhookUrl keeps it; null clears it; a new one replaces it', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    await POST(saveSlack({ webhookUrl: SLACK }));
    expect((await POST(saveSlack({}))).status).toBe(200);
    expect(stored('SLACK')).toMatchObject({ webhookUrl: SLACK });

    const next = 'https://hooks.slack.com/services/T000/B000/YYYY';
    await POST(saveSlack({ webhookUrl: next }));
    expect(stored('SLACK')['webhookUrl']).toBe(next);

    await POST(saveSlack({ webhookUrl: null }));
    expect(stored('SLACK')['webhookUrl']).toBeNull();
  });

  it('webhook: the url is kept when left out, headers are dropped (a stale tab does not write an old value back)', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    await POST(saveWebhook({ url: HOOK, headers: { Authorization: HEADER } }));
    // another tab replaces the URL
    const replaced = 'https://hooks.example.com/notify/zzzz9999';
    await POST(saveWebhook({ url: replaced }));
    // the stale tab saves without sending a URL
    await POST(saveWebhook({ includeMetadata: false }));
    expect(stored('WEBHOOK')).toMatchObject({
      url: replaced,
      headers: {}, // the old destination's headers do not follow the new URL
      includeMetadata: false,
    });
  });

  it('webhook: headers are dropped whether left out or sent; null url clears', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    await POST(saveWebhook({ url: HOOK, headers: { Authorization: HEADER } }));
    await POST(saveWebhook({ method: 'POST' }));
    expect(stored('WEBHOOK')['headers']).toEqual({});
    expect(stored('WEBHOOK')['url']).toBe(HOOK);
    await POST(saveWebhook({ headers: null }));
    expect(stored('WEBHOOK')['headers']).toEqual({});
    await POST(saveWebhook({ url: null }));
    expect(stored('WEBHOOK')['url']).toBeNull();
  });

  it('still refuses an internal URL (400) and writes nothing', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      saveWebhook({ url: 'https://169.254.169.254/latest' })
    );
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('authorization', () => {
  it.each([401, 403] as const)(
    'GET and POST answer %i without a session',
    async status => {
      verify.mockRejectedValue(new AuthError(status));
      const { GET, POST } =
        await import('@/app/api/notifications/preferences/route');
      expect((await GET(req('GET'))).status).toBe(status);
      expect((await POST(saveSlack({}))).status).toBe(status);
      expect(db.notificationSetting.findMany).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    }
  );
});

/**
 * ADR-0031: GET /api/notifications/preferences shows e-mail as on for a person with no saved row (it is sent unless a
 * person saved it off); a webhook URL on Slack's Incoming Webhook host is refused when it is saved (route and the
 * shared schema); an e-mail save with no settings keeps what is stored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AuthError } from '@/app/api/_lib/auth/request-auth';
import { notificationPreferencesSchema } from '@/app/lib/notifications/preference-schema';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const HOOK = 'https://hooks.example.com/notify/abcdef123456';
const rows = new Map<string, Record<string, unknown>>();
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

beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: 'u1', sub: 'u1' });
});

describe('GET defaults', () => {
  it('a person with no row: e-mail on, every other channel off', async () => {
    const { GET } = await import('@/app/api/notifications/preferences/route');
    const body = await (await GET(req('GET'))).json();
    const enabled = Object.fromEntries(
      body.preferences.map((p: { channel: string; isEnabled: boolean }) => [
        p.channel,
        p.isEnabled,
      ])
    );
    expect(enabled).toEqual({
      EMAIL: true,
      SLACK: false,
      WEBHOOK: false,
      SMS: false,
      IN_APP: false,
    });
  });

  it('a saved row is shown as saved, including an e-mail row that is off', async () => {
    rows.set('EMAIL', {
      id: 'r',
      userId: 'u1',
      channel: 'EMAIL',
      isEnabled: false,
      settings: {},
      severityFilter: [],
    });
    const { GET } = await import('@/app/api/notifications/preferences/route');
    const body = await (await GET(req('GET'))).json();
    expect(
      body.preferences.find((p: { channel: string }) => p.channel === 'EMAIL')
        .isEnabled
    ).toBe(false);
  });

  it.each([401, 403] as const)('%i without a session', async status => {
    verify.mockRejectedValue(new AuthError(status));
    const { GET } = await import('@/app/api/notifications/preferences/route');
    expect((await GET(req('GET'))).status).toBe(status);
  });
});

describe('a webhook URL on the Slack host', () => {
  const save = (url: string) =>
    req('POST', {
      preferences: [{ channel: 'WEBHOOK', isEnabled: true, settings: { url } }],
    });

  it('is refused with WEBHOOK_URL_IS_SLACK, and nothing is written', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(save(SLACK));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details.map((d: { message: string }) => d.message)).toContain(
      'WEBHOOK_URL_IS_SLACK'
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('is refused whatever the case of the host; a Slack-looking host elsewhere is only a webhook', () => {
    const parse = (url: string) =>
      notificationPreferencesSchema.safeParse([
        { channel: 'WEBHOOK', isEnabled: true, settings: { url } },
      ]);
    expect(parse('https://HOOKS.Slack.com/services/T/B/X').success).toBe(false);
    expect(parse('https://hooks.slack.com/anything').success).toBe(false);
    expect(parse('https://hooks.slack.com./services/T/B/X').success).toBe(
      false
    );
    expect(parse('https://hooks%2Eslack.com/services/T/B/X').success).toBe(
      false
    );
    expect(parse('https://hooks.slack.com.example.com/x').success).toBe(true);
    expect(parse(HOOK).success).toBe(true);
  });

  it('the Slack channel still takes it, and a generic webhook URL is saved', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    expect(
      (
        await POST(
          req('POST', {
            preferences: [
              {
                channel: 'SLACK',
                isEnabled: true,
                settings: { webhookUrl: SLACK },
              },
            ],
          })
        )
      ).status
    ).toBe(200);
    expect((await POST(save(HOOK))).status).toBe(200);
  });
});

describe('e-mail save without settings', () => {
  it('writes the switch and leaves the stored settings alone', async () => {
    rows.set('EMAIL', {
      id: 'r',
      userId: 'u1',
      channel: 'EMAIL',
      isEnabled: true,
      settings: { email: null, digestEnabled: true, digestFrequency: 'weekly' },
      severityFilter: [],
    });
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      req('POST', {
        preferences: [
          { channel: 'EMAIL', isEnabled: false, severityFilter: [] },
        ],
      })
    );
    expect(res.status).toBe(200);
    const update = (
      upsert.mock.calls[0]![0] as { update: Record<string, unknown> }
    ).update;
    expect(update).toMatchObject({ isEnabled: false });
    expect(update).not.toHaveProperty('settings');
    expect(rows.get('EMAIL')!['settings']).toMatchObject({
      digestEnabled: true,
    });
  });
});

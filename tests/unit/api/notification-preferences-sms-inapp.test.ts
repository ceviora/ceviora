/**
 * POST /api/notifications/preferences: SMS and in-app take no settings. An old client that sends `phoneNumber` (or an
 * in-app key) gets 400 and nothing is stored; a save with an empty `settings` works; GET never returns a phone number.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const rows = new Map<string, Record<string, unknown>>();
const verify = vi.fn();
const upsert = vi.fn(async (args: any) => {
  const key = args.where.userId_channel.channel as string;
  const next = { ...args.create, id: 'row' };
  rows.set(key, next);
  return next;
});
const db = {
  notificationSetting: {
    findMany: vi.fn(async () => [...rows.values()]),
    findUnique: vi.fn(async () => null),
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

describe.each(['SMS', 'IN_APP'])('POST %s', channel => {
  it.each([
    { phoneNumber: '+819012345678' },
    { provider: 'twilio' },
    { soundEnabled: true },
    { showPopups: true },
  ])('refuses the settings %j with 400 and stores nothing', async settings => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      req('POST', { preferences: [{ channel, isEnabled: true, settings }] })
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('Unrecognized key');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('accepts empty settings and returns none', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      req('POST', {
        preferences: [{ channel, isEnabled: true, settings: {} }],
      })
    );
    expect(res.status).toBeLessThan(300);
    expect(JSON.stringify(await res.json())).not.toContain('phoneNumber');
  });
});

it('GET returns no phone number, even for a row stored by an older version', async () => {
  rows.set('SMS', {
    id: 'row',
    userId: 'u1',
    channel: 'SMS',
    isEnabled: true,
    settings: { phoneNumber: '+819012345678', provider: 'twilio' },
    severityFilter: [],
  });
  const { GET } = await import('@/app/api/notifications/preferences/route');
  const text = JSON.stringify(await (await GET(req('GET'))).json());
  expect(text).not.toContain('phoneNumber');
  expect(text).not.toContain('+8190');
});

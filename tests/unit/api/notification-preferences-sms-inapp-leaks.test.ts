/**
 * SMS and in-app take no settings: the 400 for a phone number never echoes it, the socket handler refuses it before it
 * writes anything, a lower-case channel is refused, and an empty `settings` replaces whatever an older version stored.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { notificationPreferencesSchema } from '@/app/lib/socket-handlers/notification-preferences';

const verify = vi.fn();
const upsert = vi.fn(async (args: any) => ({ ...args.create, id: 'row' }));
const db = {
  notificationSetting: {
    findMany: vi.fn(async () => []),
    findUnique: vi.fn(async () => ({
      id: 'row',
      userId: 'u1',
      channel: 'SMS',
      isEnabled: true,
      settings: { phoneNumber: '+819012345678' },
      severityFilter: [],
    })),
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

const post = (body: unknown) =>
  new NextRequest('http://localhost:33000/api/notifications/preferences', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: 'u1', sub: 'u1' });
});

describe('POST /api/notifications/preferences', () => {
  it('the 400 for an SMS phoneNumber does not contain the number', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      post({
        preferences: [
          {
            channel: 'SMS',
            isEnabled: true,
            settings: { phoneNumber: '+819012345678' },
          },
        ],
      })
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain('+8190');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('a lower-case channel is refused with 400', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      post({ preferences: [{ channel: 'sms', isEnabled: true, settings: {} }] })
    );
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('empty settings for an SMS row that holds a phoneNumber replace it with {}', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(
      post({ preferences: [{ channel: 'SMS', isEnabled: true, settings: {} }] })
    );
    expect(res.status).toBeLessThan(300);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0]![0].update.settings).toEqual({});
  });
});

describe('socket notifications:update-preferences', () => {
  it('the payload validator refuses an SMS phoneNumber', () => {
    expect(
      notificationPreferencesSchema.safeParse([
        {
          channel: 'SMS',
          isEnabled: true,
          settings: { phoneNumber: '+819012345678' },
        },
      ]).success
    ).toBe(false);
  });

  it('the handler answers notifications:error and returns before any savePreference call', () => {
    const server = readFileSync(
      resolve(__dirname, '../../../server.ts'),
      'utf8'
    );
    const start = server.indexOf(
      "socket.on('notifications:update-preferences'"
    );
    const handler = server.slice(
      start,
      server.indexOf("socket.on('disconnect'", start)
    );
    const parse = handler.indexOf('notificationPreferencesSchema.safeParse');
    const err = handler.indexOf("socket.emit('notifications:error'", parse);
    const ret = handler.indexOf('return;', err);
    const save = handler.indexOf('savePreference(');
    expect(parse).toBeGreaterThan(-1);
    expect(err).toBeGreaterThan(parse);
    expect(handler.slice(parse, err)).toContain('!parsed.success');
    expect(ret).toBeGreaterThan(err);
    expect(save).toBeGreaterThan(ret);
  });
});

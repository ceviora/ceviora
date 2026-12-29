/**
 * The order inside the catch of a route that answers a database timeout with 503: the failure is still logged, a ZodError is a 400 even when the request text looks like a database error, and
 * any other failure stays a 500.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { NextRequest } from 'next/server';

const USER_ID = '7a1c3b9e-2d4a-4c1b-9f7e-0a1b2c3d4e50';

const timeoutError = (state: string) =>
  Object.assign(
    new Error('Invalid `prisma.x.y()` invocation: canceling statement'),
    {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: { driverAdapterError: { cause: { code: state } } },
    }
  );

const db = {
  notificationSetting: { upsert: vi.fn() },
};
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger: log }));
vi.mock('@/app/api/_lib/auth', () => ({
  verifyAuth: vi.fn(),
  verifyAuthWithBearer: vi.fn(async () => ({ sub: USER_ID })),
}));

const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost:33000${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
});
afterAll(() => {
  vi.resetModules();
});

describe('POST /api/notifications/preferences', () => {
  const valid = { preferences: [{ channel: 'EMAIL', isEnabled: true }] };

  it('answers 503 with Retry-After for a lock timeout and logs it', async () => {
    db.notificationSetting.upsert.mockRejectedValue(timeoutError('55P03'));
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const res = await POST(post('/api/notifications/preferences', valid));
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(log.error).toHaveBeenCalled();
  });

  it('answers 400 for a ZodError whose text looks like a database timeout', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const poisoned = {
      preferences: [
        {
          channel: 'EMAIL',
          isEnabled: true,
          'driverAdapterError 57014 statement timeout': 1,
        },
      ],
    };
    const res = await POST(post('/api/notifications/preferences', poisoned));
    expect(res.status).toBe(400);
    expect(db.notificationSetting.upsert).not.toHaveBeenCalled();
  });

  it('answers 400 for an invalid channel and 500 for another failure', async () => {
    const { POST } = await import('@/app/api/notifications/preferences/route');
    const bad = await POST(
      post('/api/notifications/preferences', {
        preferences: [{ channel: 'NOPE', isEnabled: true }],
      })
    );
    expect(bad.status).toBe(400);
    db.notificationSetting.upsert.mockRejectedValue(new Error('boom'));
    const res = await POST(post('/api/notifications/preferences', valid));
    expect(res.status).toBe(500);
  });
});

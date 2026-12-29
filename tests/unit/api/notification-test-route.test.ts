/** POST /api/notifications/test: a limit per user and channel, and an email test goes to the account address only. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AuthError } from '@/app/api/_lib/auth/request-auth';
import { TestRecipientNotAllowedError } from '@/app/api/_lib/notifications/test-recipient';

const verify = vi.fn();
const sendTest = vi.fn(async () => undefined);
const check = vi.fn();

vi.mock('@/app/api/_lib/auth', () => ({
  verifyAuth: vi.fn(),
  verifyAuthWithBearer: (...a: unknown[]) => verify(...a),
}));
vi.mock('@/app/api/_lib/notifications/notification-service', () => ({
  notificationService: {
    sendTestNotification: (...a: unknown[]) => sendTest(...(a as [])),
  },
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiterService: { check: (...a: unknown[]) => check(...a) },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const post = (body: unknown) =>
  new NextRequest('http://localhost:33000/api/notifications/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: 'u1', sub: 'u1', email: 'Me@Example.com' });
  check.mockResolvedValue({ success: true });
});

describe('rate limit', () => {
  it('counts per user and channel: 5 per 10 minutes', async () => {
    const { POST } = await import('@/app/api/notifications/test/route');
    expect((await POST(post({ channel: 'SLACK' }))).status).toBe(200);
    expect(check).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        limit: 5,
        window: '10m',
        userId: 'u1',
        keyPath: '/api/notifications/test/SLACK',
      })
    );
  });

  it('429 with Retry-After, and nothing is sent', async () => {
    check.mockResolvedValue({ success: false, retryAfter: 123 });
    const { POST } = await import('@/app/api/notifications/test/route');
    const res = await POST(post({ channel: 'WEBHOOK' }));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('123');
    expect(sendTest).not.toHaveBeenCalled();
  });
});

describe('email destination', () => {
  it('a refused recipient (another saved address) is a 400 with a code, and no detail of it', async () => {
    sendTest.mockRejectedValueOnce(new TestRecipientNotAllowedError());
    const { POST } = await import('@/app/api/notifications/test/route');
    const res = await POST(post({ channel: 'EMAIL' }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('TEST_EMAIL_OWN_ADDRESS_ONLY');
  });

  it('another failure is a generic 500', async () => {
    sendTest.mockRejectedValueOnce(new Error('smtp down at 10.0.0.5'));
    const { POST } = await import('@/app/api/notifications/test/route');
    const res = await POST(post({ channel: 'EMAIL' }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('10.0.0.5');
  });
});

describe('input and authorization', () => {
  it('400 for an unknown channel', async () => {
    const { POST } = await import('@/app/api/notifications/test/route');
    expect((await POST(post({ channel: 'FAX' }))).status).toBe(400);
    expect(sendTest).not.toHaveBeenCalled();
  });

  it.each([401, 403] as const)(
    '%i without a session, before any limit or send',
    async status => {
      verify.mockRejectedValue(new AuthError(status));
      const { POST } = await import('@/app/api/notifications/test/route');
      expect((await POST(post({ channel: 'SLACK' }))).status).toBe(status);
      expect(check).not.toHaveBeenCalled();
      expect(sendTest).not.toHaveBeenCalled();
    }
  );
});

/** POST /api/notifications/test (ADR-0031): the status and the code of each failure, and nothing of the other side */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { AuthError } from '@/app/api/_lib/auth/request-auth';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import {
  DestinationError,
  SendConfigError,
} from '@/app/lib/notifications/send-failure';
import {
  TestEmailNotVerifiedError,
  TestRecipientNotAllowedError,
} from '@/app/api/_lib/notifications/test-recipient';

const verify = vi.fn();
const sendTest = vi.fn(async () => undefined);
const check = vi.fn();
const warn = vi.fn();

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
  logger: {
    error: vi.fn(),
    warn: (...a: unknown[]) => warn(...a),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

const post = (channel = 'WEBHOOK') =>
  new NextRequest('http://localhost:33000/api/notifications/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: 'u1', sub: 'u1', email: 'me@example.com' });
  check.mockResolvedValue({ success: true });
});

const fail = async (error: unknown) => {
  sendTest.mockRejectedValueOnce(error);
  const { POST } = await import('@/app/api/notifications/test/route');
  const res = await POST(post());
  return { status: res.status, body: await res.json() };
};

describe('failures of a test send', () => {
  it.each([
    [new SendConfigError('CHANNEL_NOT_ENABLED'), 'CHANNEL_NOT_ENABLED'],
    [new SendConfigError('DESTINATION_MISSING'), 'DESTINATION_MISSING'],
    [new SendConfigError('CHANNEL_NOT_SUPPORTED'), 'CHANNEL_NOT_SUPPORTED'],
    [new SendConfigError('WEBHOOK_URL_IS_SLACK'), 'WEBHOOK_URL_IS_SLACK'],
    [new TestEmailNotVerifiedError(), 'TEST_EMAIL_NOT_VERIFIED'],
    [new TestRecipientNotAllowedError(), 'TEST_EMAIL_OWN_ADDRESS_ONLY'],
  ])(
    'a setting of the person is a 400 with the code (%#)',
    async (error, code) => {
      const { status, body } = await fail(error);
      expect(status).toBe(400);
      expect(body.code).toBe(code);
    }
  );

  it.each([
    [new UnsafeOutboundUrlError('private-address'), 'DESTINATION_NOT_ALLOWED'],
    [new DestinationError(404), 'DESTINATION_REJECTED'],
    [new DestinationError(429), 'DESTINATION_RATE_LIMITED'],
    [new DestinationError(502), 'DESTINATION_UNAVAILABLE'],
    [new DestinationError(null), 'DESTINATION_UNAVAILABLE'],
  ])(
    'a failure at the destination is a 422 with the code, not a 5xx (%#)',
    async (error, code) => {
      const { status, body } = await fail(error);
      expect(status).toBe(422);
      expect(body.code).toBe(code);
    }
  );

  it('an unknown failure is the fixed 500 without a code and without its text', async () => {
    const { status, body } = await fail(new Error('smtp down at 10.0.0.5'));
    expect(status).toBe(500);
    expect(body).not.toHaveProperty('code');
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });

  it('what the destination answered and why an address was refused are not in any answer', async () => {
    const answers = [
      await fail(new UnsafeOutboundUrlError('private-address')),
      await fail(new DestinationError(500)),
      await fail(
        Object.assign(new Error('An HTTP protocol error occurred'), {
          code: 'slack_webhook_http_error',
          statusCode: 403,
          body: 'invalid_token for workspace acme',
        })
      ),
    ].map(a => JSON.stringify(a.body));
    for (const text of answers) {
      expect(text).not.toContain('upstreamStatus');
      expect(text).not.toMatch(
        /private-address|invalid_token|acme|Destination not allowed/
      );
    }
    expect(answers[2]).toContain('DESTINATION_REJECTED');
  });

  it('a destination failure is logged as its code and the status it answered (log only; the response has neither the status)', async () => {
    await fail(new DestinationError(503));
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      metadata: { code: 'DESTINATION_UNAVAILABLE', upstreamStatus: 503 },
    });
  });
});

describe('authorization is unchanged', () => {
  it.each([401, 403] as const)('%i before any send', async status => {
    verify.mockRejectedValue(new AuthError(status));
    const { POST } = await import('@/app/api/notifications/test/route');
    expect((await POST(post())).status).toBe(status);
    expect(sendTest).not.toHaveBeenCalled();
  });
  it('no user is a 401', async () => {
    verify.mockResolvedValue(null);
    const { POST } = await import('@/app/api/notifications/test/route');
    expect((await POST(post())).status).toBe(401);
  });
});

describe('a mail that stayed on this machine', () => {
  it('the answer says delivery local; a real send has no such field', async () => {
    const { POST } = await import('@/app/api/notifications/test/route');
    sendTest.mockResolvedValueOnce({ local: true } as never);
    expect((await (await POST(post('EMAIL'))).json()).delivery).toBe('local');
    sendTest.mockResolvedValueOnce({ local: false } as never);
    expect(await (await POST(post('EMAIL'))).json()).not.toHaveProperty(
      'delivery'
    );
  });
});

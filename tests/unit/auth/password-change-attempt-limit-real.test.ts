/**
 * The per-user attempt limit of the password change through the real in-memory limiter (SEC-2): the 31st attempt of a
 * user in the window is a 429 whatever address (trusted, as in production), header, query or path spelling it carries,
 * and another user is not affected. Only the guard, the lockout and the change itself are stood in for.
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

// Trust the address headers as the server does behind its proxy, so each address below is a different client (SEC-3)
markClientIpHeadersTrusted();

vi.stubEnv('REDIS_URL', '');

const who = vi.hoisted(() => ({ id: 'u1' }));
vi.mock('@/app/lib/auth/rbac', async () =>
  (await import('./protected-handler-mock')).protectedHandlerAs(() => who.id)
);
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: vi.fn().mockResolvedValue({ locked: false }),
    recordFailedAttempt: vi.fn(),
    clearLockout: vi.fn(),
  }),
}));
// Every attempt is refused by the policy: the right current password, a new password it does not take (no bcrypt here)
const changePassword = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ success: false, errors: ['refused'] })
);
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: { changePassword },
}));

const post = (url = 'http://localhost:33000/api/user/profile', headers = {}) =>
  new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify({
      currentPassword: 'Old-Password-123!x',
      newPassword: 'New-Password-456@y',
    }),
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('the attempt limit with the real limiter', () => {
  beforeEach(() => {
    who.id = 'u1';
  });

  it('30 attempts pass, the 31st is a 429 from any address or spelling, and another user still passes', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    for (let i = 0; i < 30; i++) {
      expect((await POST(post(), {})).status).toBe(400);
    }
    expect(changePassword).toHaveBeenCalledTimes(30);

    const variants: [string, Record<string, string>][] = [
      ['http://localhost:33000/api/user/profile', {}],
      [
        'http://localhost:33000/api/user/profile',
        { 'x-ceviora-client-ip': '203.0.113.7' },
      ],
      [
        'http://localhost:33000/api/user/profile',
        { 'x-forwarded-for': '198.51.100.9' },
      ],
      ['http://localhost:33000/api/user/profile', { 'x-user-id': 'u2' }],
      ['http://localhost:33000/api/user/profile?id=u2', {}],
      ['http://localhost:33000/api/user/%70rofile', {}],
      ['http://localhost:33000/api/user/profile%23x', {}],
    ];
    for (const [url, headers] of variants) {
      const res = await POST(post(url, headers), {});
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    }
    expect(changePassword).toHaveBeenCalledTimes(30);

    who.id = 'u2';
    expect((await POST(post(), {})).status).toBe(400);
    expect(changePassword).toHaveBeenCalledTimes(31);
  });
});

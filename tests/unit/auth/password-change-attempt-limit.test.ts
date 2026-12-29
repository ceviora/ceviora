/**
 * The password change has a per-user attempt limit (TPA-12): attempts with the right current password and a new password
 * the policy refuses cost a bcrypt comparison but are not failed attempts, so the lockout does not count them. Over the
 * limit the route answers 429 with Retry-After before the lockout check, the change budget or any bcrypt.
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clearPasswordHasher,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';

vi.stubEnv('REDIS_URL', '');

const limiter = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('@/app/api/_lib/middleware/rateLimiter', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/middleware/rateLimiter')
  >()),
  rateLimiterService: limiter,
}));
const lockout = vi.hoisted(() => ({
  isLocked: vi.fn(),
  recordFailedAttempt: vi.fn(),
  clearLockout: vi.fn(),
}));
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => lockout,
}));
const budget = vi.hoisted(() => ({ withPasswordChangeBudget: vi.fn() }));
vi.mock('@/app/lib/auth/password-change-budget', () => budget);
vi.mock('@/app/lib/auth/rbac', async () =>
  (await import('./protected-handler-mock')).protectedHandlerAs('u1')
);

const BODY = {
  currentPassword: 'Old-Password-123!x',
  newPassword: 'New-Password-456@y',
};
const post = (body: unknown = BODY, headers: Record<string, string> = {}) =>
  new NextRequest('http://localhost:33000/api/user/profile', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('the per-user attempt limit of the password change', () => {
  const compare = vi.fn();
  const hash = vi.fn();
  beforeEach(() => {
    limiter.check.mockReset();
    lockout.isLocked.mockReset();
    budget.withPasswordChangeBudget.mockReset();
    compare.mockReset();
    hash.mockReset();
    registerPasswordHasher({ compare, hash });
  });
  afterEach(() => clearPasswordHasher());

  it('over the limit is a 429 with Retry-After, before the lockout, the budget and any bcrypt', async () => {
    limiter.check.mockResolvedValue({ success: false, retryAfter: 42 });
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect(await res.json()).toEqual({
      error: 'Too many password change attempts, please try again later',
    });
    expect(lockout.isLocked).not.toHaveBeenCalled();
    expect(budget.withPasswordChangeBudget).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
  });

  it('counts per resolved user on its own key, 30 in 15 minutes, whatever user id the request carries', async () => {
    limiter.check.mockResolvedValue({ success: false, retryAfter: 1 });
    const { POST } = await import('@/app/api/user/profile/route');
    await POST(
      post(
        { ...BODY, userId: 'attacker', id: 'attacker' },
        {
          'x-user-id': 'attacker',
        }
      ),
      {}
    );
    expect(limiter.check).toHaveBeenCalledTimes(1);
    const [, options] = limiter.check.mock.calls[0]!;
    expect(options).toEqual({
      limit: 30,
      window: '15m',
      keyPath: '/api/user/profile#password-change',
      userId: 'u1',
    });
  });

  it.each([
    ['under a second', { success: false, retryAfter: 0 }],
    ['missing', { success: false }],
  ])('a Retry-After that is %s is 1', async (_name, result) => {
    limiter.check.mockResolvedValue(result);
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('1');
  });

  it('a check that failed is a 429 of its own (message and log), refused before the lockout, the budget and any bcrypt', async () => {
    limiter.check.mockResolvedValue({
      success: false,
      retryAfter: 5,
      failed: true,
    });
    const { logger } = await import('@/app/lib/monitoring/logger');
    const warn = vi.spyOn(logger, 'warn');
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(await res.json()).toEqual({
      error:
        'Password change is temporarily unavailable, please try again later',
    });
    expect(warn).toHaveBeenCalledWith(
      'Password change refused: the attempt limit could not be checked',
      { userId: 'u1' }
    );
    expect(lockout.isLocked).not.toHaveBeenCalled();
    expect(budget.withPasswordChangeBudget).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a body that fails validation is a 400 and uses no attempt', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post({ currentPassword: '', newPassword: 'x' }), {});
    expect(res.status).toBe(400);
    expect(limiter.check).not.toHaveBeenCalled();
  });
});

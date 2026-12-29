/**
 * An unavailable password hasher (the bcrypt threads cannot answer) is the same 503 as a full budget for an account that
 * exists, one that does not and a deleted one; it is not a wrong password (no failed attempt, no lock), makes no
 * session, and gives the budget place back (ADR-0027 section 3).
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { passwordChecksInFlight } from '@/app/lib/auth/password-check-budget';
import {
  clearPasswordHasher,
  PasswordHasherUnavailableError,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  recordFailedLogin: vi.fn(),
  createSession: vi.fn(),
  setAuthCookies: vi.fn(),
  rateLimiter: vi.fn(async () => null),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUnique } },
}));
vi.mock('@/app/api/_lib/auth/session-store', () => ({
  isLoginLocked: () => false,
  recordFailedLogin: mocks.recordFailedLogin,
  createSessionIfHashUnchanged: mocks.createSession,
  cutOffFor: vi.fn(),
  lockUser: vi.fn(),
  revokeAllSessions: vi.fn(),
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: mocks.rateLimiter,
}));
vi.mock('@/app/api/_lib/auth', () => ({
  setAuthCookies: mocks.setAuthCookies,
  signWebSocketToken: vi.fn(() => 'ws'),
}));

const live = {
  id: 'u1',
  email: 'a@example.test',
  name: 'A',
  role: 'USER',
  passwordHash: '$2b$12$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  lockedUntil: null,
  deletedAt: null,
  teamMembers: [],
};

const post = async (email = 'a@example.test') => {
  const { POST } = await import('@/app/api/auth/login/route');
  const res = await POST(
    new NextRequest('http://localhost:33000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ email, password: 'typed' }),
    })
  );
  return {
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    body: (await res.json()) as unknown,
  };
};

const unavailableTotal = async () => {
  const values = (
    await metricsRegistry
      .getSingleMetric('ceviora_auth_password_hasher_unavailable_total')!
      .get()
  ).values;
  return values.reduce((sum, v) => sum + v.value, 0);
};

describe('login with an unavailable password hasher', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.rateLimiter.mockResolvedValue(null);
    mocks.findUnique.mockResolvedValue(live);
    registerPasswordHasher({
      compare: () =>
        Promise.reject(new PasswordHasherUnavailableError('timeout')),
      hash: () => Promise.reject(new PasswordHasherUnavailableError('timeout')),
    });
  });
  afterEach(() => clearPasswordHasher());

  it('gives an existing, a missing and a deleted account the identical 503, and counts no failure and makes no session', async () => {
    const before = await unavailableTotal();
    const existing = await post();
    mocks.findUnique.mockResolvedValue(null);
    const missing = await post('nobody@example.test');
    mocks.findUnique.mockResolvedValue({ ...live, deletedAt: new Date() });
    const deleted = await post();

    expect(existing.status).toBe(503);
    expect(existing.retryAfter).toMatch(/^\d+$/);
    expect(existing.body).toStrictEqual({
      error: 'Service temporarily unavailable',
      code: 'LOGIN_BUSY',
    });
    expect(missing).toStrictEqual(existing);
    expect(deleted).toStrictEqual(existing);
    expect(mocks.recordFailedLogin).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.setAuthCookies).not.toHaveBeenCalled();
    // each one counted by the hasher
    expect(await unavailableTotal()).toBe(before + 3);
  });

  it('gives the budget place back, so the next login can run', async () => {
    await post();
    mocks.findUnique.mockResolvedValue(null);
    await post('nobody@example.test');
    expect(passwordChecksInFlight()).toBe(0);
  });

  it('a hasher that answers true for a thread fault is not a pass: a non-boolean is a 503, not a session', async () => {
    registerPasswordHasher({
      compare: () => Promise.resolve('true' as unknown as boolean),
      hash: () => Promise.resolve('x'),
    });
    const res = await post();
    expect(res.status).toBe(503);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('a plain failure of bcrypt is still a 401', async () => {
    registerPasswordHasher({
      compare: () => Promise.reject(new Error('password hash failed')),
      hash: () => Promise.reject(new Error('password hash failed')),
    });
    const res = await post();
    expect(res.status).toBe(401);
  });
});

/**
 * A busy database gives the same 503 on both paths of a login: the wrong password (its failure is counted by a query
 * that waits for a pooled connection) and the right one (its session is made in a transaction that waits `maxWait`).
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  compare: vi.fn(),
  recordFailedLogin: vi.fn(),
  createSession: vi.fn(),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUnique } },
}));
vi.mock('bcryptjs', () => ({
  default: { compare: mocks.compare },
}));
vi.mock('@/app/api/_lib/auth/session-store', () => ({
  isLoginLocked: () => false,
  recordFailedLogin: mocks.recordFailedLogin,
  createSessionIfHashUnchanged: mocks.createSession,
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: async () => null,
}));
vi.mock('@/app/api/_lib/auth', () => ({
  setAuthCookies: vi.fn(),
  signWebSocketToken: vi.fn(),
}));
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: { spendPasswordCheck: vi.fn() },
}));
const poolTimeout = () => new Error('timeout exceeded when trying to connect');
const startTimeout = () =>
  Object.assign(new Error('Unable to start a transaction in the given time.'), {
    code: 'P2028',
  });

const post = async () => {
  const { POST } = await import('@/app/api/auth/login/route');
  const res = await POST(
    new NextRequest('http://localhost:33000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ email: 'a@example.test', password: 'typed' }),
    })
  );
  return {
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    body: await res.json(),
  };
};

describe('login when the database is busy', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findUnique.mockResolvedValue({
      id: 'u1',
      email: 'a@example.test',
      passwordHash: 'h',
      lockedUntil: null,
      deletedAt: null,
      teamMembers: [],
    });
  });

  it('a wrong password whose failure cannot get a connection, and a right one whose transaction cannot start, get the same 503', async () => {
    mocks.compare.mockResolvedValue(false);
    mocks.recordFailedLogin.mockRejectedValue(poolTimeout());
    const wrong = await post();
    mocks.compare.mockResolvedValue(true);
    mocks.createSession.mockRejectedValue(startTimeout());
    const right = await post();
    expect(wrong.status).toBe(503);
    expect(right).toStrictEqual(wrong);
    expect(wrong.body).toStrictEqual({
      error: 'Service temporarily unavailable',
      code: 'DB_TIMEOUT',
    });
    expect(wrong.retryAfter).toBe('5');
  });

  it('a user lookup that cannot get a connection is the same 503', async () => {
    mocks.findUnique.mockRejectedValue(poolTimeout());
    expect((await post()).status).toBe(503);
  });
});

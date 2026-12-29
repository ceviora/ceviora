/**
 * The login logs carry the device label, never the raw User-Agent (ADR-0027, operator-privacy): the success log and the
 * rate-limit log, and the label is what reaches the session store.
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { authLogger } from '@/app/lib/monitoring/logger';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  compare: vi.fn(),
  createSession: vi.fn(),
  rateLimiter: vi.fn(),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUnique } },
}));
vi.mock('bcryptjs', () => ({ default: { compare: mocks.compare } }));
vi.mock('@/app/api/_lib/auth/session-store', () => ({
  isLoginLocked: () => false,
  recordFailedLogin: vi.fn(),
  createSessionIfHashUnchanged: mocks.createSession,
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: mocks.rateLimiter,
}));
vi.mock('@/app/api/_lib/auth', () => ({
  setAuthCookies: vi.fn(),
  signWebSocketToken: vi.fn(() => 'ws'),
}));
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: { spendPasswordCheck: vi.fn() },
}));

const RAW =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const live = {
  id: 'u1',
  email: 'a@example.test',
  name: 'A',
  role: 'USER',
  passwordHash: 'h',
  lockedUntil: null,
  deletedAt: null,
  teamMembers: [],
};

const post = async (userAgent: string) => {
  const { POST } = await import('@/app/api/auth/login/route');
  return POST(
    new NextRequest('http://localhost:33000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'user-agent': userAgent,
      },
      body: JSON.stringify({ email: 'a@example.test', password: 'typed' }),
    })
  );
};

describe('login logs and the raw User-Agent', () => {
  const logged = () =>
    JSON.stringify([
      ...vi.mocked(authLogger.info).mock.calls,
      ...vi.mocked(authLogger.warn).mock.calls,
    ]);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(authLogger, 'info').mockImplementation(() => undefined);
    vi.spyOn(authLogger, 'warn').mockImplementation(() => undefined);
    mocks.rateLimiter.mockResolvedValue(null);
    mocks.findUnique.mockResolvedValue(live);
    mocks.compare.mockResolvedValue(true);
    mocks.createSession.mockResolvedValue({ id: 's1' });
  });

  it('a successful login logs the label and hands it to the session store', async () => {
    expect((await post(RAW)).status).toBe(200);
    const text = logged();
    expect(text).toContain('Chrome · macOS');
    expect(text).not.toContain('AppleWebKit');
    expect(text).not.toContain('Mozilla');
    expect(mocks.createSession.mock.calls[0]![3]).toBe('Chrome · macOS');
  });

  it('a login with an unknown or hostile agent logs no part of it', async () => {
    await post('<script>alert(1)</script> AppleWebKit evil/1.0');
    const text = logged();
    expect(text).not.toContain('script');
    expect(text).not.toContain('AppleWebKit');
    expect(mocks.createSession.mock.calls[0]![3]).toBeNull();
  });

  it('a rate-limited login logs the label, not the raw header', async () => {
    mocks.rateLimiter.mockResolvedValue(new Response('{}', { status: 429 }));
    expect((await post(RAW)).status).toBe(429);
    const text = logged();
    expect(text).toContain('Chrome · macOS');
    expect(text).not.toContain('AppleWebKit');
  });
});

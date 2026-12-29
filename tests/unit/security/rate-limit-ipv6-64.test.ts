// @vitest-environment node
/**
 * The remaining address-counting limiters round an IPv6 address to its /64: two addresses of one /64 share a counter.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

const { store, redis } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    setex: vi.fn(async (k: string, _t: number, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    on: vi.fn(),
  };
  return { store, redis };
});
vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: vi.fn(() => redis),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { auditLog: { findFirst: vi.fn(), create: vi.fn(async () => ({})) } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const A = '2001:db8:1:2::1';
const B = '2001:db8:1:2:ffff:ffff:ffff:ffff';
const OTHER = '2001:db8:1:3::1';

const req = (ip: string, headers: Record<string, string> = {}) =>
  new NextRequest('http://localhost/api/x', {
    method: 'POST',
    headers: { 'x-ceviora-client-ip': ip, ...headers },
  });

describe('csp-report limiter', () => {
  it('counts the addresses of one /64 together', async () => {
    const { POST } = await import('@/app/api/security/csp-report/route');
    const send = (ip: string) =>
      POST(req(ip, { 'content-type': 'text/plain' })).then(r => r.status);

    for (let i = 0; i < 25; i++) expect(await send(A)).toBe(400);
    for (let i = 0; i < 25; i++) expect(await send(B)).toBe(400);
    expect(await send('2001:db8:1:2::77')).toBe(429);
    expect(await send(OTHER)).toBe(400);
  });
});

describe('ci check failure counter', () => {
  it('blocks a /64 after the failures of its addresses together', async () => {
    const { ciRateLimit } =
      await import('@/app/lib/supply-chain/ci-rate-limit');
    const now = Date.now();
    for (let i = 0; i < 200 && !ciRateLimit.blockedAddress(A, now); i++) {
      ciRateLimit.recordFailure(i % 2 ? A : B, now);
    }
    expect(ciRateLimit.blockedAddress('2001:db8:1:2::42', now)).toBe(true);
    expect(ciRateLimit.blockedAddress(OTHER, now)).toBe(false);
  });
});

describe('account lockout by address', () => {
  beforeEach(() => store.clear());

  it('locks the /64 after failures from its addresses, and clears it for all', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    for (let i = 0; i < 5; i++) {
      await lockout.recordFailedAttempt(undefined, i % 2 ? A : B);
    }

    expect(
      (await lockout.isLocked(undefined, '2001:db8:1:2::42')).isLocked
    ).toBe(true);
    expect((await lockout.isLocked(undefined, OTHER)).isLocked).toBe(false);

    await lockout.clearLockout(undefined, A);
    expect((await lockout.isLocked(undefined, B)).isLocked).toBe(false);
  });
});

describe('Socket.IO handshake limit key', () => {
  it('is one key for the addresses of a /64, and another for another /64 or an IPv4 address', async () => {
    const { socketHandshakeIpKey } =
      await import('@/app/lib/auth/socket-identity');
    expect(socketHandshakeIpKey(A)).toBe(socketHandshakeIpKey(B));
    expect(socketHandshakeIpKey(OTHER)).not.toBe(socketHandshakeIpKey(A));
    expect(socketHandshakeIpKey('203.0.113.9')).toBe('ip:203.0.113.9');
  });
});

// @vitest-environment node
/**
 * The leftovers of #400 (task 01a24564): both limiters without Redis (the in-memory path).
 * - a limit of 0 refuses from the first request in rateLimiter.ts too, whoever the caller is (SEC-3 / CRO-4);
 * - the per-request debug line of the memory path names neither the key nor the hashed address (CRO-3);
 * - `/api/auth/register` has no route: it is neither configured nor counted by address only (B6);
 * - a failed user lookup is plain anonymous, with no `unavailable` mark that nothing reads (TDA-1 / CRO-2);
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

const hoisted = vi.hoisted(() => {
  process.env['UNIFIED_RATE_LIMITING'] = 'true';
  delete process.env['REDIS_URL']; // the in-memory limiters
  return {
    resolve: vi.fn(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});

vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: hoisted.resolve,
}));
vi.mock('@/app/lib/monitoring/logger', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/monitoring/logger')>()),
  logger: hoisted.log,
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));

vi.resetModules();
const unified = await import('@/app/api/_lib/middleware/unified-rate-limiter');
const plain = await import('@/app/api/_lib/middleware/rateLimiter');
const { isIpOnlyPath } =
  await import('@/app/api/_lib/middleware/rate-limit-identity');
const { SESSION_MINTING_PATHS } =
  await import('@/app/api/_lib/auth/same-origin');
const { checkWindow } = await import('@/app/api/_lib/middleware/redis-window');

const asUser = () =>
  hoisted.resolve.mockResolvedValue({
    ok: true,
    user: {
      id: 'user-0',
      email: 'user-0@example.invalid',
      role: 'USER',
      name: null,
    },
  });
const allLogged = () =>
  JSON.stringify(Object.values(hoisted.log).flatMap(fn => fn.mock.calls));

beforeEach(() => {
  vi.clearAllMocks();
  unified.cleanupUnifiedRateLimiter();
  hoisted.resolve.mockReset();
  hoisted.resolve.mockResolvedValue({ ok: false, reason: 'missing' });
});

describe('rateLimiter.ts: a limit of 0 (SEC-3 / CRO-4)', () => {
  it('refuses from the first request, with a valid token too (the user is not looked up)', async () => {
    const configs = plain.rateLimitConfigs as Record<string, unknown>;
    configs['/api/test/role-zero'] = {
      windowMs: 60_000,
      maxRequests: { anonymous: 0 },
      message: 'role zero',
    };
    asUser();
    const res = await plain.rateLimiter(
      new NextRequest('http://localhost:33000/api/test/role-zero', {
        headers: { authorization: 'Bearer user-token' },
      })
    );
    expect(res?.status).toBe(429);
    expect(res?.headers.get('X-RateLimit-Limit')).toBe('0');
    expect(Number(res?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(hoisted.resolve).not.toHaveBeenCalled();
  });
});

describe('unifiedRateLimiter without Redis (CRO-3)', () => {
  it('the memory path logs its check without the key or the hashed address, allowed or refused', async () => {
    const attempt = () =>
      unified.unifiedRateLimiter(
        new NextRequest('http://localhost:33000/api/auth/login', {
          method: 'POST',
        })
      );
    for (let i = 0; i < 5; i++) expect(await attempt()).toBeNull();
    expect((await attempt())?.status).toBe(429);

    expect(
      hoisted.log.debug.mock.calls.some(
        c => c[0] === 'Rate limit checked via memory'
      )
    ).toBe(true);
    expect(allLogged()).not.toMatch(/ip:|rate_limit:v2/);
    // nor the bare hash of the address (#402 CRO-1)
    const hash = unified
      .getClientIdentifier(
        new NextRequest('http://localhost:33000/api/auth/login')
      )
      .replace(/^ip:/, '');
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(allLogged()).not.toContain(hash);
  });
});

describe('the Redis window refuses a limit of 0 from the first request (#402 SEC-2)', () => {
  it('is not allowed, and the member it added is removed again', async () => {
    const zrem = vi.fn(async () => 1);
    const pipeline = {
      zremrangebyscore: () => pipeline,
      zadd: () => pipeline,
      zcard: () => pipeline,
      expire: () => pipeline,
      exec: async () => [
        [null, 0],
        [null, 1],
        [null, 1],
        [null, 1],
      ],
    };
    const redis = { pipeline: () => pipeline, zrem } as never;
    const result = await checkWindow(redis, {
      key: 'k',
      maxRequests: 0,
      windowMs: 60_000,
      ttlSeconds: 70,
    });
    expect(result.allowed).toBe(false);
    expect(zrem).toHaveBeenCalledTimes(1);
  });
});

// B6 / #402 TPA-1 / SEC-1: what is pinned is the rule, not the absence of one path. A configured path has a route, an
// identity route is configured and counted by address only together, and every session-minting path is counted by
// address only. Adding a register route therefore fails here until it is configured, not the other way round.
describe('identity routes and the limiter configs stay in step', () => {
  const routeFile = (path: string) =>
    existsSync(join(process.cwd(), 'app', path, 'route.ts'));

  it('every configured path (but the default and the test paths of this file) has a route', () => {
    for (const key of [
      ...Object.keys(plain.rateLimitConfigs),
      ...Object.keys(unified.UNIFIED_RATE_LIMIT_CONFIGS),
    ].filter(k => k !== 'default' && !k.startsWith('/api/test/')))
      expect(routeFile(key), key).toBe(true);
  });

  it('a register route, the address-only rule and the config exist together (none of them today)', () => {
    const path = '/api/auth/register';
    const exists = routeFile(path);
    expect(isIpOnlyPath(path)).toBe(exists);
    expect(path in plain.rateLimitConfigs).toBe(exists);
  });

  it('every session-minting path is counted by address only', () => {
    expect(SESSION_MINTING_PATHS.length).toBeGreaterThan(0);
    for (const path of SESSION_MINTING_PATHS)
      expect(isIpOnlyPath(path), path).toBe(true);
  });

  it('every session-minting path has a config of its own in rateLimiter.ts (not the default)', () => {
    for (const path of SESSION_MINTING_PATHS)
      expect(path in plain.rateLimitConfigs, path).toBe(true);
  });
});

describe('no marks that nothing reads (TDA-1 / TDA-2 / CRO-2)', () => {
  it('a failed user lookup is plain anonymous', async () => {
    hoisted.resolve.mockResolvedValue({ ok: false, reason: 'unavailable' });
    expect(
      await unified.extractUserFromRequest(
        new NextRequest('http://localhost:33000/api/teams')
      )
    ).toEqual({ role: 'anonymous' });
    hoisted.resolve.mockRejectedValue(new Error('db down'));
    expect(
      await unified.extractUserFromRequest(
        new NextRequest('http://localhost:33000/api/teams')
      )
    ).toEqual({ role: 'anonymous' });
  });
});

describe('rateLimiter.ts: a limit that is not a number (#402 r2 CRO-3)', () => {
  it('refuses on every request, with a Retry-After', async () => {
    const configs = plain.rateLimitConfigs as Record<string, unknown>;
    configs['/api/test/role-nan'] = {
      windowMs: 60_000,
      maxRequests: { anonymous: Number.NaN },
      message: 'role nan',
    };
    asUser();
    const attempt = () =>
      plain.rateLimiter(
        new NextRequest('http://localhost:33000/api/test/role-nan', {
          headers: { authorization: 'Bearer user-token' },
        })
      );
    for (let i = 0; i < 2; i++) {
      const res = await attempt();
      expect(res?.status).toBe(429);
      expect(Number(res?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('unified extractUserFromRequest returns the id and the role only (#405 N3)', () => {
  it('has no other field (an email would be a PII nobody reads)', async () => {
    hoisted.resolve.mockResolvedValue({
      ok: true,
      user: {
        id: 'user-9',
        email: 'user-9@example.invalid',
        role: 'SUPER_ADMIN',
        name: 'Nine',
      },
    });
    expect(
      await unified.extractUserFromRequest(
        new NextRequest('http://localhost:33000/api/teams')
      )
    ).toEqual({ userId: 'user-9', role: 'ADMIN' });
  });
});

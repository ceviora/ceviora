/**
 * Unit tests for Unified Rate Limiter and Target Risk Statistics Data Integrity
 * P0 CRITICAL: Tests the SRP5 consolidated rate limiting implementation and risk distribution accuracy
 * Validates the fix for hardcoded zero values in getTargetRiskStats
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  afterAll,
} from 'vitest';
import { NextRequest } from 'next/server';

// The limiter reads its feature flag and the Redis URL once, when the module is evaluated: set them before the import.
// A Redis client is configured, and it is a fake whose pipeline fails: the limiter has to fall back to its memory store.
const hoisted = vi.hoisted(() => {
  process.env['UNIFIED_RATE_LIMITING'] = 'true';
  process.env['REDIS_URL'] = 'redis://unit-test-redis:6379';
  const pipeline = {
    zremrangebyscore: vi.fn(),
    zadd: vi.fn(),
    zcard: vi.fn(),
    expire: vi.fn(),
    exec: vi.fn(),
  };
  return {
    pipeline,
    redisClient: {
      on: vi.fn(),
      pipeline: vi.fn(() => pipeline),
      zrem: vi.fn(),
      disconnect: vi.fn(),
      status: 'ready',
    },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    mockPrisma: {
      target: {
        count: vi.fn(),
        findMany: vi.fn(),
      },
    },
  };
});
const { mockPrisma } = hoisted;

// Mock dependencies
// The user of a request comes from the resolver the routes use (the rate limit key; covered with real tokens in
// rate-limit-key-resolution.test.ts)
vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: vi.fn(),
}));

vi.mock('@/app/lib/monitoring/logger', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/monitoring/logger')>()),
  logger: hoisted.log,
}));

vi.mock('@/app/lib/prisma', () => ({
  prisma: hoisted.mockPrisma,
}));

vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/config/redis.config')>()),
  createRedisClient: vi.fn(() => hoisted.redisClient),
}));

// vitest runs with isolate: false: modules another file already loaded (with the real resolver) stay cached in this
// worker. Drop them before the dynamic imports so the limiter under test binds to this file's mock of request-auth.
vi.resetModules();
const {
  UNIFIED_RATE_LIMIT_CONFIGS,
  unifiedRateLimiter,
  checkMemoryRateLimit,
  extractUserFromRequest,
  getClientIdentifier,
  withUnifiedRateLimit,
  cleanupUnifiedRateLimiter,
} = await import('@/app/api/_lib/middleware/unified-rate-limiter');
const { resolveRequestUser } = await import('@/app/api/_lib/auth/request-auth');
// A route with no anonymous allowance (the real one of this kind was removed with the legacy feature)
UNIFIED_RATE_LIMIT_CONFIGS['/api/test/strict'] = {
  windowMs: 60 * 1000,
  maxRequests: { ADMIN: 100, USER: 10, anonymous: 0 }, // no anonymous access
  message: 'Strict endpoint rate limit exceeded',
  priority: 'high',
};

afterAll(() => {
  vi.resetModules(); // do not leave modules bound to this file's mocks cached for the next file
});

const mockedResolve = vi.mocked(resolveRequestUser);
const resolvedUser = (id: string, role: string, email: string) =>
  ({ ok: true, user: { id, email, role, name: null } }) as const;

describe('Unified Rate Limiter', () => {
  let mockRequest: NextRequest;

  beforeEach(() => {
    vi.clearAllMocks();
    // The fake Redis fails: every check goes to the memory fallback
    hoisted.pipeline.exec.mockReset();
    hoisted.pipeline.exec.mockRejectedValue(
      new Error('Redis connection failed')
    );
    mockedResolve.mockReset();
    mockedResolve.mockResolvedValue({ ok: false, reason: 'missing' });

    // Create mock request
    mockRequest = new NextRequest('http://localhost:33000/api/test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '192.168.1.1',
      },
    });
  });

  describe('Feature Flag Control', () => {
    it('should bypass when feature flag is disabled', async () => {
      // The flag is read at import: load a copy of the module with the flag off
      const previous = process.env['UNIFIED_RATE_LIMITING'];
      process.env['UNIFIED_RATE_LIMITING'] = 'false';
      try {
        vi.resetModules();
        const disabled =
          await import('@/app/api/_lib/middleware/unified-rate-limiter');

        // Even an anonymous call with a limit of 0 (it would be refused with the flag on) passes while the flag is off
        const result = await disabled.unifiedRateLimiter(
          new NextRequest('http://localhost:33000/api/test/strict', {
            method: 'POST',
          }),
          {
            customLimits: { maxRequests: { ADMIN: 0, USER: 0, anonymous: 0 } },
          }
        );
        expect(result).toBeNull();
      } finally {
        process.env['UNIFIED_RATE_LIMITING'] = previous;
        vi.resetModules();
      }
    });

    it('should process when feature flag is enabled', async () => {
      const result = await unifiedRateLimiter(mockRequest);

      // An anonymous request within its limit is allowed (null) and gets the policy headers
      expect(result).toBeNull();
      expect(mockRequest.headers.get('X-RateLimit-Policy')).toBe(
        'unified-v2-anonymous'
      );
      expect(mockRequest.headers.get('X-RateLimit-Limit')).toBe('30');
    });
  });

  describe('API Protection', () => {
    it('should allow authenticated requests', async () => {
      const authRequest = new NextRequest('http://localhost:33000/api/test', {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-token',
          'x-forwarded-for': '192.168.1.1',
        },
      });

      // Mock successful token verification
      mockedResolve.mockResolvedValueOnce(
        resolvedUser('user-123', 'USER', 'user@example.com')
      );

      const result = await unifiedRateLimiter(authRequest);

      // Should allow the request (return null) for authenticated user, with the USER limit
      expect(result).toBeNull();
      expect(authRequest.headers.get('X-RateLimit-Policy')).toBe(
        'unified-v2-user'
      );
      expect(authRequest.headers.get('X-RateLimit-Limit')).toBe('100');
    });

    it('should answer 429 with Retry-After when a client exceeds its limit', async () => {
      // /api/auth/login allows 5 anonymous attempts per 15 minutes
      const attempt = () =>
        unifiedRateLimiter(
          new NextRequest('http://localhost:33000/api/auth/login', {
            method: 'POST',
            headers: { 'x-forwarded-for': '198.51.100.23' },
          })
        );

      for (let i = 0; i < 5; i++) {
        expect(await attempt()).toBeNull();
      }
      const blocked = await attempt();

      expect(blocked?.status).toBe(429);
      expect(Number(blocked?.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(blocked?.headers.get('X-RateLimit-Remaining')).toBe('0');
      const body = await blocked?.json();
      expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(body.policy).toMatchObject({
        role: 'anonymous',
        limit: 5,
        current: 6,
      });
    });
  });

  describe('Memory Rate Limiting', () => {
    it('should correctly track request counts', () => {
      const key = 'test-key';
      const maxRequests = 5;
      const windowMs = 60000;

      // First request should be allowed
      let result = checkMemoryRateLimit(key, maxRequests, windowMs);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(4);
      expect(result.current).toBe(1);

      // Make more requests
      for (let i = 0; i < 4; i++) {
        result = checkMemoryRateLimit(key, maxRequests, windowMs);
      }

      // 5th request should still be allowed
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(0);
      expect(result.current).toBe(5);

      // 6th request should be blocked
      result = checkMemoryRateLimit(key, maxRequests, windowMs);
      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
      expect(result.current).toBe(6);
    });

    it('should clean up old requests from sliding window', () => {
      vi.useFakeTimers();
      try {
        const key = 'sliding-window-test';
        const maxRequests = 3;
        const windowMs = 1000; // 1 second

        // Make initial requests
        checkMemoryRateLimit(key, maxRequests, windowMs);
        checkMemoryRateLimit(key, maxRequests, windowMs);
        checkMemoryRateLimit(key, maxRequests, windowMs);

        // Next request should be blocked
        expect(checkMemoryRateLimit(key, maxRequests, windowMs).allowed).toBe(
          false
        );

        // Once the window has passed, the old requests no longer count
        vi.advanceTimersByTime(1100);
        const result = checkMemoryRateLimit(key, maxRequests, windowMs);
        expect(result.allowed).toBe(true);
        expect(result.current).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('User Authentication and Role Extraction', () => {
    it('should extract user from valid JWT token', async () => {
      const request = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          authorization: 'Bearer valid-jwt-token',
        },
      });

      mockedResolve.mockResolvedValueOnce(
        resolvedUser('user-123', 'ADMIN', 'admin@example.com')
      );

      const result = await extractUserFromRequest(request);

      expect(result.userId).toBe('user-123');
      expect(result.role).toBe('ADMIN');
      expect(result).not.toHaveProperty('email');
      expect(mockedResolve).toHaveBeenCalledWith(request);
    });

    it('should return anonymous role for invalid token', async () => {
      const request = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          authorization: 'Bearer invalid-token',
        },
      });

      mockedResolve.mockResolvedValueOnce({
        ok: false,
        reason: 'invalid-token',
      });

      const result = await extractUserFromRequest(request);

      expect(result.role).toBe('anonymous');
      expect(result.userId).toBeUndefined();
    });

    it('should return anonymous role when no authorization header', async () => {
      const request = new NextRequest('http://localhost:33000/api/test');

      const result = await extractUserFromRequest(request);

      expect(result.role).toBe('anonymous');
      expect(result.userId).toBeUndefined();
    });
  });

  describe('Client Identification', () => {
    it('should use user ID for authenticated users', () => {
      const request = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          'x-forwarded-for': '192.168.1.1',
        },
      });

      const identifier = getClientIdentifier(request, 'user-123');

      expect(identifier).toBe('user:user-123');
    });

    it('should use hashed IP for anonymous users', () => {
      const request = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          'x-forwarded-for': '192.168.1.1',
        },
      });

      const identifier = getClientIdentifier(request);

      expect(identifier).toMatch(/^ip:[a-f0-9]{16}$/);
      expect(identifier).not.toContain('192.168.1.1');
    });

    it('should handle multiple forwarded IPs', () => {
      const chain = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          'x-forwarded-for': '192.168.1.1, 10.0.0.1, 172.16.0.1',
        },
      });
      const first = new NextRequest('http://localhost:33000/api/test', {
        headers: {
          'x-forwarded-for': '192.168.1.1',
        },
      });

      // Should use the first IP in the chain
      expect(getClientIdentifier(chain)).toMatch(/^ip:[a-f0-9]{16}$/);
      expect(getClientIdentifier(chain)).toBe(getClientIdentifier(first));
    });
  });

  describe('Error Handling', () => {
    it('should fall back to the memory limiter (not fail open) on Redis errors', async () => {
      // Redis fails on every check (beforeEach): the request is counted in memory, so the limit still holds
      const attempt = () =>
        unifiedRateLimiter(
          new NextRequest('http://localhost:33000/api/redis-fallback', {
            method: 'POST',
            headers: { 'x-forwarded-for': '198.51.100.77' },
          })
        );
      const limit = 30; // anonymous default per minute

      for (let i = 0; i < limit; i++) {
        expect(await attempt()).toBeNull();
      }
      const blocked = await attempt();

      expect(hoisted.pipeline.exec).toHaveBeenCalled();
      expect(blocked?.status).toBe(429);
    });

    it('should handle malformed requests gracefully', async () => {
      const malformedRequest = new NextRequest(
        'http://localhost:33000/api/test'
      );
      // A request whose URL cannot be parsed: the limiter fails closed (503 + Retry-After; it logs the kind only)
      Object.defineProperty(malformedRequest, 'url', { value: 'invalid-url' });

      const result = await unifiedRateLimiter(malformedRequest);

      expect(result?.status).toBe(503);
      expect(result?.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/);
    });
  });
});

// Moved from unified-rate-limiter-fail-closed.test.ts (TDA-1 of #367): the limiter fails closed. An exception it did
// not expect (Redis alone falls back to the in-memory limiter) is a 503 + Retry-After, never a pass. The body and the
// log name nothing of the failure. Flag off still passes.
describe('fail closed', () => {
  const SECRET_DETAIL = 'secret-detail-do-not-leak';

  /** A request whose URL cannot be parsed: the limiter throws outside the Redis path. */
  function unparseable(): NextRequest {
    const req = new NextRequest('http://localhost:33000/api/test');
    Object.defineProperty(req, 'url', { value: 'invalid-url' });
    return req;
  }

  /** Options whose read throws an error that carries a detail the client must not see. */
  function throwingOptions() {
    return {
      get customLimits(): never {
        throw new Error(SECRET_DETAIL);
      },
    };
  }

  beforeEach(() => {
    // The tests above count anonymous requests to /api/auth/login in this module's memory store; the separate
    // file these tests came from started with an empty one
    cleanupUnifiedRateLimiter();
    vi.clearAllMocks();
    hoisted.pipeline.exec.mockReset();
    hoisted.pipeline.exec.mockRejectedValue(
      new Error('Redis connection failed')
    );
    vi.mocked(resolveRequestUser).mockReset();
    vi.mocked(resolveRequestUser).mockResolvedValue({
      ok: false,
      reason: 'missing',
    });
  });

  describe('unifiedRateLimiter: unexpected exception', () => {
    it('answers 503 with Retry-After and no-store, not a pass', async () => {
      const res = await unifiedRateLimiter(unparseable());

      expect(res).not.toBeNull();
      expect(res?.status).toBe(503);
      expect(res?.headers.get('Retry-After')).toBe('5');
      expect(res?.headers.get('Cache-Control')).toBe('no-store');
    });

    it('does not put the error message or a stack in the body', async () => {
      const res = await unifiedRateLimiter(
        new NextRequest('http://localhost:33000/api/test'),
        throwingOptions()
      );

      expect(res?.status).toBe(503);
      const text = await res!.text();
      expect(text).not.toContain(SECRET_DETAIL);
      expect(text).not.toMatch(/stack|at .*\(/i);
      const body = JSON.parse(text) as Record<string, unknown>;
      expect(body['code']).toBe('RATE_LIMITER_UNAVAILABLE');
      expect(typeof body['requestId']).toBe('string');
    });

    it('logs the requestId and the kind of the error, not its message', async () => {
      await unifiedRateLimiter(
        new NextRequest('http://localhost:33000/api/test'),
        throwingOptions()
      );

      const call = hoisted.log.error.mock.calls.find(
        c => c[0] === 'Unified rate limiter error'
      );
      expect(call).toBeDefined();
      const meta = call![1] as Record<string, unknown>;
      expect(meta['errorKind']).toBe('Error');
      expect(typeof meta['requestId']).toBe('string');
      expect(JSON.stringify(meta)).not.toContain(SECRET_DETAIL);
      expect(meta).not.toHaveProperty('stack');
      expect(meta).not.toHaveProperty('error');
    });

    it('still counts in memory when only Redis fails (429 past the limit, no 503)', async () => {
      const attempt = () =>
        unifiedRateLimiter(
          new NextRequest('http://localhost:33000/api/auth/login', {
            method: 'POST',
            headers: { 'x-forwarded-for': '198.51.100.201' },
          })
        );

      for (let i = 0; i < 5; i++) expect(await attempt()).toBeNull();
      expect((await attempt())?.status).toBe(429);
    });

    it('passes with the flag off, even for a request that would fail', async () => {
      const previous = process.env['UNIFIED_RATE_LIMITING'];
      process.env['UNIFIED_RATE_LIMITING'] = 'false';
      try {
        vi.resetModules();
        const off =
          await import('@/app/api/_lib/middleware/unified-rate-limiter');
        expect(await off.unifiedRateLimiter(unparseable())).toBeNull();
      } finally {
        process.env['UNIFIED_RATE_LIMITING'] = previous;
        vi.resetModules();
      }
    });
  });

  describe('callers: a failed limiter never reaches the handler', () => {
    it('withUnifiedRateLimit (webhook, invite, management API) returns the 503 and skips the handler', async () => {
      const handler = vi.fn(async () => new Response('handled'));
      const wrapped = withUnifiedRateLimit(handler, {
        customLimits: {
          maxRequests: { ADMIN: 600, USER: 600, anonymous: 600 },
        },
      });

      const res = (await wrapped(unparseable())) as Response;

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('5');
      expect(handler).not.toHaveBeenCalled();
    });
  });
  // New in #400 (no hooks of its own: the state above is reset by the beforeEach of this describe).
  describe('the logs and the limit of a role', () => {
    const allLogged = () =>
      JSON.stringify(Object.values(hoisted.log).flatMap(fn => fn.mock.calls));
    const login = () =>
      unifiedRateLimiter(
        new NextRequest('http://localhost:33000/api/auth/login', {
          method: 'POST',
        })
      );

    // T-C (TPA, decision 01a24544; #367 SEC-3): the 429 log carries no client id, only the path and the role
    it('the 429 log names no client id and no hashed address', async () => {
      for (let i = 0; i < 5; i++) expect(await login()).toBeNull();
      expect((await login())?.status).toBe(429);

      const call = hoisted.log.warn.mock.calls.find(
        c => c[0] === 'Rate limit exceeded'
      );
      expect(call).toBeDefined();
      const meta = call![1] as Record<string, unknown>;
      expect(meta).not.toHaveProperty('clientId');
      expect(meta['pathname']).toBe('/api/auth/login');
      expect(meta['userRole']).toBe('anonymous');
      expect(allLogged()).not.toMatch(/ip:|rate_limit:v2/);
    });

    // #400 SEC-1 / TPA-2: the per-request debug line of the Redis path carried the key (with the hashed address)
    it('no log line of an allowed or a refused request through Redis names the key or the hashed address', async () => {
      const counted = (n: number) => [
        [null, 0],
        [null, 1],
        [null, n],
        [null, 1],
      ];
      hoisted.pipeline.exec.mockReset();
      hoisted.pipeline.exec
        .mockResolvedValueOnce(counted(1))
        .mockResolvedValueOnce(counted(6));
      expect(await login()).toBeNull();
      expect((await login())?.status).toBe(429);

      expect(
        hoisted.log.debug.mock.calls.some(
          c => c[0] === 'Rate limit checked via Redis'
        )
      ).toBe(true);
      expect(allLogged()).not.toMatch(/ip:|rate_limit:v2/);
    });

    // #400 SEC-2 / CRO-1 / TPA-1: a role limit of 0 refuses that role from the first request (`??`, not `||`)
    it('a role whose limit is 0 is refused from the first request, not given the anonymous limit', async () => {
      vi.mocked(resolveRequestUser).mockResolvedValue(
        resolvedUser('user-0', 'USER', 'user-0@example.invalid')
      );
      const res = await unifiedRateLimiter(
        new NextRequest('http://localhost:33000/api/role-zero', {
          headers: { authorization: 'Bearer user-token' },
        }),
        {
          customLimits: { maxRequests: { ADMIN: 100, USER: 0, anonymous: 30 } },
        }
      );
      expect(res?.status).toBe(429);
    });
  });
});

// Moved from unified-rate-limiter-resolution-log.test.ts (TDA-7 of #366): a user resolution that throws is counted by
// address (unavailable), and what is logged about it is the kind and the code of the error, never its message.
describe('user resolution log', () => {
  const SECRET = 'Bearer-eyJhbGciOi-secret-token-and-postgres://user:pw@db/x';

  describe('extractUserFromRequest when the resolution throws', () => {
    beforeEach(() => vi.clearAllMocks());

    it('counts by address and logs no part of the error message', async () => {
      const error = Object.assign(new TypeError(SECRET), { code: 'P1001' });
      vi.mocked(resolveRequestUser).mockRejectedValue(error);

      const user = await extractUserFromRequest(
        new NextRequest('http://localhost:33000/api/teams')
      );

      expect(user).toEqual({ role: 'anonymous' });
      const logged = JSON.stringify(
        Object.values(hoisted.log).flatMap(fn => fn.mock.calls)
      );
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('eyJhbGciOi');
      expect(logged).toContain('TypeError');
      expect(logged).toContain('P1001');
    });
  });
});

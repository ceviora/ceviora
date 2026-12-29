/**
 * When Redis fails, the limiters must keep limiting from memory, not allow everything (fail-open would let an
 * attacker disable rate limiting by taking Redis down or making it slow).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { createRedisClient } = vi.hoisted(() => ({
  createRedisClient: vi.fn(),
}));

vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: vi.fn(async () => ({ ok: false, reason: 'missing' })),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** A Redis client whose pipeline rejects, as when the connection drops mid-request. */
function failingRedis() {
  const pipeline = {
    zremrangebyscore: vi.fn().mockReturnThis(),
    zadd: vi.fn().mockReturnThis(),
    zcard: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    exec: vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Stream isn't writeable and enableOfflineQueue options is false"
        )
      ),
  };
  return {
    on: vi.fn(),
    pipeline: vi.fn(() => pipeline),
    zrem: vi.fn(),
    disconnect: vi.fn(),
    status: 'wait',
  };
}

const request = (path = '/api/some-endpoint') =>
  new NextRequest(`http://localhost${path}`, {
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });

describe('rate limiters fall back to memory when Redis fails', () => {
  beforeEach(() => {
    vi.resetModules();
    createRedisClient.mockReset();
    createRedisClient.mockImplementation(() => failingRedis());
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates the Redis client fail-fast (no offline queue, 1 retry per request)', async () => {
    await import('@/app/api/_lib/middleware/rateLimiter');
    await import('@/app/api/_lib/middleware/unified-rate-limiter');

    expect(createRedisClient).toHaveBeenCalledTimes(2);
    for (const [options] of createRedisClient.mock.calls) {
      expect(options).toMatchObject({
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
    }
  });

  it('only the unified limiter resolves the user, through the mocked resolver (the mock of request-auth is the one in effect)', async () => {
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(vi.isMockFunction(resolveRequestUser)).toBe(true);
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const { unifiedRateLimiter } =
      await import('@/app/api/_lib/middleware/unified-rate-limiter');
    const first = request();
    const second = request();
    await rateLimiter(first);
    await unifiedRateLimiter(second);
    expect(resolveRequestUser).not.toHaveBeenCalledWith(first);
    expect(resolveRequestUser).toHaveBeenCalledWith(second);
  });

  it('rateLimiter: requests over the limit get 429 even though the Redis pipeline rejects', async () => {
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');

    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const response = await rateLimiter(request());
      statuses.push(response?.status ?? 200);
    }

    // default anonymous limit is 30 requests per minute
    expect(statuses.slice(0, 30).every(s => s === 200)).toBe(true);
    expect(statuses.slice(30).every(s => s === 429)).toBe(true);
  });

  it('rateLimiter service check: reports failure over the limit when Redis rejects', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');

    const results = [];
    for (let i = 0; i < 5; i++) {
      results.push(
        await rateLimiterService.check(request(), { limit: 3, window: '1m' })
      );
    }

    expect(results.map(r => r.success)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('unifiedRateLimiter: requests over the limit get 429 even though the Redis pipeline rejects', async () => {
    const { unifiedRateLimiter } =
      await import('@/app/api/_lib/middleware/unified-rate-limiter');

    const statuses: number[] = [];
    for (let i = 0; i < 400; i++) {
      const response = await unifiedRateLimiter(request(), {
        customLimits: {
          maxRequests: { anonymous: 5, USER: 5, ADMIN: 5 },
        } as never,
      });
      statuses.push(response?.status ?? 200);
    }

    expect(statuses.slice(0, 5).every(s => s === 200)).toBe(true);
    expect(statuses.slice(5).every(s => s === 429)).toBe(true);
  });
});

// @vitest-environment node
/**
 * rateLimiter.ts: a refused request leaves the Redis window (same member for zadd and zrem), and a failure of the
 * limiter itself does not let login / refresh through (memory limiter, or 503).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

const { createRedisClient, getClientIp } = vi.hoisted(() => ({
  createRedisClient: vi.fn(),
  getClientIp: vi.fn(),
}));

vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/lib/client-ip', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client-ip')>()),
  getClientIp,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** A sorted-set Redis double: the members of each key, with the pipeline and zrem the limiter uses. */
function fakeRedis() {
  const sets = new Map<string, Set<string>>();
  const pipeline = () => {
    const ops: Array<() => unknown> = [];
    const p = {
      zremrangebyscore: vi.fn(() => {
        ops.push(() => 0);
        return p;
      }),
      zadd: vi.fn((key: string, _score: number, member: string) => {
        ops.push(() => {
          const set = sets.get(key) ?? new Set<string>();
          set.add(member);
          sets.set(key, set);
          return 1;
        });
        return p;
      }),
      zcard: vi.fn((key: string) => {
        ops.push(() => sets.get(key)?.size ?? 0);
        return p;
      }),
      expire: vi.fn(() => {
        ops.push(() => 1);
        return p;
      }),
      exec: vi.fn(async () => ops.map(op => [null, op()])),
    };
    return p;
  };
  return {
    sets,
    on: vi.fn(),
    pipeline: vi.fn(pipeline),
    zrem: vi.fn(async (key: string, member: string) =>
      sets.get(key)?.delete(member) ? 1 : 0
    ),
    disconnect: vi.fn(),
    status: 'ready',
  };
}

const request = (path: string) =>
  new NextRequest(`http://localhost${path}`, { method: 'POST' });

describe('rateLimiter Redis window', () => {
  beforeEach(() => {
    vi.resetModules();
    getClientIp.mockReset().mockReturnValue('203.0.113.9');
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('never holds more than maxRequests members, however many requests are refused', async () => {
    const redis = fakeRedis();
    createRedisClient.mockReset().mockImplementation(() => redis);
    const { rateLimiter, rateLimitConfigs } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const max = rateLimitConfigs['/api/auth/login'].maxRequests.anonymous;

    let refused = 0;
    for (let i = 0; i < max + 20; i++) {
      const res = await rateLimiter(request('/api/auth/login'));
      if (res?.status === 429) refused++;
    }

    expect(refused).toBe(20);
    expect(redis.zrem).toHaveBeenCalledTimes(20);
    for (const members of redis.sets.values()) {
      expect(members.size).toBeLessThanOrEqual(max);
    }
  });

  it('keys the counter by a hash of the client address: no raw address in the key, one key per address', async () => {
    const redis = fakeRedis();
    createRedisClient.mockReset().mockImplementation(() => redis);
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');

    await rateLimiter(request('/api/auth/login'));
    const keys = [...redis.sets.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^rate_limit:\/api\/auth\/login:ip:[0-9a-f]{16}$/);
    expect(keys[0]).not.toContain('203.0.113.9');

    await rateLimiter(request('/api/auth/login')); // the same address: the same key
    expect(redis.sets.size).toBe(1);

    getClientIp.mockReturnValue('203.0.113.10'); // another address: a key of its own
    await rateLimiter(request('/api/auth/login'));
    expect(redis.sets.size).toBe(2);
  });
});

describe('rateLimiter failure of the limiter itself', () => {
  beforeEach(() => {
    vi.resetModules();
    createRedisClient.mockReset();
    getClientIp.mockReset().mockReturnValue('203.0.113.9');
    vi.stubEnv('REDIS_URL', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['/api/auth/login', '/api/auth/refresh'])(
    '%s is counted by the memory limiter when the identifier fails once, not let through',
    async path => {
      const { rateLimiter, rateLimitConfigs } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      const max =
        rateLimitConfigs[path as keyof typeof rateLimitConfigs].maxRequests
          .anonymous;

      const statuses: Array<number | null> = [];
      for (let i = 0; i < max + 2; i++) {
        getClientIp.mockImplementationOnce(() => {
          throw new Error('boom');
        });
        const res = await rateLimiter(request(path));
        statuses.push(res?.status ?? null);
        if (res?.status === 429) {
          expect(res.headers.get('X-RateLimit-Limit')).toBe(String(max));
          expect(res.headers.get('Retry-After')).toBeTruthy();
        }
      }

      expect(statuses.slice(0, max).every(s => s === null)).toBe(true);
      expect(statuses.slice(max)).toEqual([429, 429]);
    }
  );

  it.each(['/api/auth/login', '/api/auth/refresh'])(
    '%s gets a 503 when the limiter fails and cannot count either',
    async path => {
      const { rateLimiter } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      getClientIp.mockImplementation(() => {
        throw new Error('boom');
      });

      const res = await rateLimiter(request(path));

      expect(res?.status).toBe(503);
      expect(res?.headers.get('Retry-After')).toBeTruthy();
    }
  );

  it('another path gets a 503 too when the limiter fails and cannot count either', async () => {
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    getClientIp.mockImplementation(() => {
      throw new Error('boom');
    });

    const res = await rateLimiter(request('/api/other'));

    expect(res?.status).toBe(503);
    expect(res?.headers.get('Retry-After')).toBeTruthy();
  });

  it('another path is counted by the memory limiter when the identifier fails once per request (30 pass, then 429)', async () => {
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const statuses: Array<number | null> = [];
    for (let i = 0; i < 32; i++) {
      getClientIp.mockImplementationOnce(() => {
        throw new Error('boom');
      });
      statuses.push((await rateLimiter(request('/api/other')))?.status ?? null);
    }
    expect(statuses.slice(0, 30).every(s => s === null)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });
});

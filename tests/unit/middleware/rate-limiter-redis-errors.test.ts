// @vitest-environment node
/**
 * ioredis resolves exec() with [error, value] per command when Redis refuses a write or the stream cannot be written.
 * Both Redis limiters must read that as a failure (count in memory), not as a count of 0 that lets every request in;
 * and a failed zrem leaves a refused request refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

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

type Reply = Array<[Error | null, unknown]>;

/** A Redis whose pipeline replies with whatever `reply()` returns, and whose zrem is `zrem`. */
function redisReplying(reply: () => Reply, zrem = vi.fn(async () => 1)) {
  const pipeline = () => {
    const p: Record<string, unknown> = {};
    for (const name of ['zremrangebyscore', 'zadd', 'zcard', 'expire']) {
      p[name] = vi.fn(() => p);
    }
    p['exec'] = vi.fn(async () => reply());
    return p;
  };
  return { on: vi.fn(), pipeline: vi.fn(pipeline), zrem, disconnect: vi.fn() };
}

const failed = (message: string): [Error, null] => [new Error(message), null];
const allFail = (): Reply => [
  failed('MISCONF'),
  failed('MISCONF'),
  failed('MISCONF'),
  failed('MISCONF'),
];

const login = () =>
  new NextRequest('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'x-ceviora-client-ip': '203.0.113.9' },
  });

const LIMITERS = [
  [
    'rateLimiter',
    async () =>
      (await import('@/app/api/_lib/middleware/rateLimiter')).rateLimiter,
  ],
  [
    'unifiedRateLimiter',
    async () =>
      (await import('@/app/api/_lib/middleware/unified-rate-limiter'))
        .unifiedRateLimiter,
  ],
] as const;

describe.each(LIMITERS)(
  '%s with a Redis that answers with errors',
  (_n, load) => {
    beforeEach(() => {
      vi.resetModules();
      vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
      vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
    });
    afterEach(() => vi.unstubAllEnvs());

    const sixthStatus = async (
      limiter: (r: NextRequest) => Promise<unknown>
    ) => {
      let last: { status?: number } | null = null;
      for (let i = 0; i < 6; i++) {
        last = (await limiter(login())) as { status?: number } | null;
      }
      return last?.status;
    };

    it('every command failing: the 6th login is a 429', async () => {
      createRedisClient
        .mockReset()
        .mockImplementation(() => redisReplying(allFail));
      expect(await sixthStatus(await load())).toBe(429);
    });

    it('only zadd failing while zcard says 5: the 6th login is a 429 (memory counts)', async () => {
      createRedisClient
        .mockReset()
        .mockImplementation(() =>
          redisReplying(() => [
            [null, 0],
            failed('READONLY'),
            [null, 5],
            [null, 1],
          ])
        );
      expect(await sixthStatus(await load())).toBe(429);
    });

    it('a zcard that is not a number: the 6th login is a 429', async () => {
      createRedisClient.mockReset().mockImplementation(() =>
        redisReplying(() => [
          [null, 0],
          [null, 1],
          [null, null],
          [null, 1],
        ])
      );
      expect(await sixthStatus(await load())).toBe(429);
    });

    it('a zrem that rejects leaves the refused request refused', async () => {
      const zrem = vi.fn(async () => {
        throw new Error('Connection is closed.');
      });
      createRedisClient.mockReset().mockImplementation(() =>
        redisReplying(
          () => [
            [null, 0],
            [null, 1],
            [null, 6],
            [null, 1],
          ],
          zrem
        )
      );
      const limiter = await load();

      const res = (await limiter(login())) as { status?: number } | null;

      expect(res?.status).toBe(429);
      expect(zrem).toHaveBeenCalledTimes(1);
    });
  }
);

// @vitest-environment node
/**
 * The window of both Redis limiters is built, read and decided in redis-window.ts only. A fallback to the in-memory
 * limiter is counted in ceviora_rate_limit_fallback_total{limiter} at every entry point, and logged once per interval,
 * not once per request. A connection error does not switch a limiter to memory for good.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

const { createRedisClient, logger } = vi.hoisted(() => ({
  createRedisClient: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: vi.fn(async () => ({ ok: false, reason: 'missing' })),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger }));

type Reply = Array<[Error | null, unknown]>;

/** A Redis that records the pipeline calls in order and replies with `reply()` */
function recordingRedis(reply: () => Reply) {
  const calls: Array<[string, unknown[]]> = [];
  const pipeline = () => {
    const p: Record<string, unknown> = {};
    for (const name of ['zremrangebyscore', 'zadd', 'zcard', 'expire']) {
      p[name] = vi.fn((...args: unknown[]) => {
        calls.push([name, args]);
        return p;
      });
    }
    p['exec'] = vi.fn(async () => reply());
    return p;
  };
  return {
    calls,
    redis: {
      on: vi.fn(),
      pipeline: vi.fn(pipeline),
      zrem: vi.fn(async () => 1),
      disconnect: vi.fn(),
    },
  };
}

const ok = (count: number): Reply => [
  [null, 0],
  [null, 1],
  [null, count],
  [null, 1],
];
const allFail = (): Reply =>
  Array.from({ length: 4 }, () => [new Error('MISCONF'), null]);

async function fallbackValue(limiter: string): Promise<number> {
  const { metricsRegistry } = await import('@/app/lib/monitoring/metrics');
  const metric = await metricsRegistry
    .getSingleMetric('ceviora_rate_limit_fallback_total')!
    .get();
  return metric.values.find(v => v.labels['limiter'] === limiter)?.value ?? NaN;
}

const fallbackLines = () =>
  logger.error.mock.calls.filter(
    ([message]) =>
      message === 'Rate limit Redis check failed, using in-memory limiter'
  );

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe('addToWindow', () => {
  it('builds [zremrangebyscore, zadd, zcard, expire] and returns the zcard reply', async () => {
    const { addToWindow } =
      await import('@/app/api/_lib/middleware/redis-window');
    const { calls, redis } = recordingRedis(() => ok(7));
    const count = await addToWindow(redis as never, {
      key: 'k',
      now: 10_000,
      windowMs: 1_000,
      member: 'm-1',
      ttlSeconds: 11,
    });
    expect(count).toBe(7);
    expect(calls).toEqual([
      ['zremrangebyscore', ['k', '-inf', 9_000]],
      ['zadd', ['k', 10_000, 'm-1']],
      ['zcard', ['k']],
      ['expire', ['k', 11]],
    ]);
  });

  it('throws when a command of the pipeline failed', async () => {
    const { addToWindow } =
      await import('@/app/api/_lib/middleware/redis-window');
    const { redis } = recordingRedis(() => [
      [null, 0],
      [new Error('READONLY'), null],
      [null, 1],
      [null, 1],
    ]);
    await expect(
      addToWindow(redis as never, {
        key: 'k',
        now: 1,
        windowMs: 1,
        member: 'm',
        ttlSeconds: 1,
      })
    ).rejects.toThrow('READONLY');
  });
});

describe('checkWindow', () => {
  it('allows up to maxRequests in the window, this request included', async () => {
    const { checkWindow } =
      await import('@/app/api/_lib/middleware/redis-window');
    const { redis } = recordingRedis(() => ok(3));
    const result = await checkWindow(redis as never, {
      key: 'k',
      maxRequests: 3,
      windowMs: 1_000,
      ttlSeconds: 1,
      now: 5_000,
    });
    expect(result).toEqual({
      allowed: true,
      remaining: 0,
      resetAt: 6_000,
      current: 3,
    });
    expect(redis.zrem).not.toHaveBeenCalled();
  });

  it('refuses past maxRequests and removes the very member it added', async () => {
    const { checkWindow } =
      await import('@/app/api/_lib/middleware/redis-window');
    const { calls, redis } = recordingRedis(() => ok(4));
    const result = await checkWindow(redis as never, {
      key: 'k',
      maxRequests: 3,
      windowMs: 1_000,
      ttlSeconds: 1,
      now: 5_000,
    });
    expect(result.allowed).toBe(false);
    const added = calls.find(([name]) => name === 'zadd')![1][2];
    expect(redis.zrem).toHaveBeenCalledWith('k', added);
  });
});

describe('neither limiter builds or decides a window of its own', () => {
  it.each([
    'app/api/_lib/middleware/rateLimiter.ts',
    'app/api/_lib/middleware/unified-rate-limiter.ts',
  ])('%s', file => {
    const code = readFileSync(resolve(process.cwd(), file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\.pipeline\(/);
    expect(code).not.toMatch(/\.zcard\(|\.zrem\(|removeRefused\(/);
    expect(code).toMatch(/\bcheckWindow\(redisClient,/);
  });
});

describe('reportFallback', () => {
  it('counts every fallback and logs one line per limiter and message in an interval', async () => {
    const { reportFallback, resetFallbackLog, FALLBACK_LOG_INTERVAL_MS } =
      await import('@/app/api/_lib/middleware/redis-window');
    resetFallbackLog();
    const before = await fallbackValue('unified');
    for (let i = 0; i < 50; i += 1) {
      reportFallback('unified', new Error('OOM'), 1_000 + i);
    }
    expect((await fallbackValue('unified')) - before).toBe(50);
    expect(fallbackLines()).toHaveLength(1);

    // Another message logs at once; the same message logs again after the interval, with the suppressed count
    reportFallback('unified', new Error('READONLY'), 2_000);
    reportFallback(
      'unified',
      new Error('OOM'),
      1_000 + FALLBACK_LOG_INTERVAL_MS
    );
    expect(fallbackLines()).toHaveLength(3);
    expect(fallbackLines()[2]![1]).toMatchObject({
      limiter: 'unified',
      error: 'OOM',
      suppressedSinceLastLog: 49,
    });
  });

  it('past the tracked number of messages, logs one "more kinds" line per interval and still counts each', async () => {
    const { reportFallback, resetFallbackLog, FALLBACK_LOG_MAX_IDS } =
      await import('@/app/api/_lib/middleware/redis-window');
    resetFallbackLog();
    const before = await fallbackValue('route');
    for (let i = 0; i < FALLBACK_LOG_MAX_IDS + 5; i += 1) {
      reportFallback('route', new Error(`E${i}`), 10_000);
    }
    expect((await fallbackValue('route')) - before).toBe(
      FALLBACK_LOG_MAX_IDS + 5
    );
    const lines = fallbackLines();
    expect(lines).toHaveLength(FALLBACK_LOG_MAX_IDS + 1);
    expect(lines.at(-1)![1]).toMatchObject({
      limiter: 'route',
      error: 'more kinds of Redis errors than are tracked',
    });
  });

  it('forgets the messages of a past interval, so a new message logs again', async () => {
    const {
      reportFallback,
      resetFallbackLog,
      FALLBACK_LOG_MAX_IDS,
      FALLBACK_LOG_INTERVAL_MS,
    } = await import('@/app/api/_lib/middleware/redis-window');
    resetFallbackLog();
    for (let i = 0; i < FALLBACK_LOG_MAX_IDS; i += 1) {
      reportFallback('route', new Error(`E${i}`), 10_000);
    }
    logger.error.mockClear();
    reportFallback(
      'route',
      new Error('fresh'),
      10_000 + FALLBACK_LOG_INTERVAL_MS
    );
    expect(fallbackLines()).toHaveLength(1);
    expect(fallbackLines()[0]![1]).toMatchObject({ error: 'fresh' });
  });

  it('never throws, even when logging fails', async () => {
    const { reportFallback, resetFallbackLog } =
      await import('@/app/api/_lib/middleware/redis-window');
    resetFallbackLog();
    logger.error.mockImplementationOnce(() => {
      throw new Error('log sink down');
    });
    expect(() => reportFallback('route', new Error('x'), 1)).not.toThrow();
  });

  it('exposes every limiter series at 0 before any fallback', async () => {
    await import('@/app/api/_lib/middleware/redis-window');
    for (const limiter of ['route', 'route_service', 'unified']) {
      expect(Number.isFinite(await fallbackValue(limiter))).toBe(true);
    }
  });
});

const ip = (n: number) => ({ 'x-ceviora-client-ip': `203.0.113.${n}` });
const request = (path: string, n: number) =>
  new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: ip(n),
  });

const ENTRY_POINTS = [
  [
    'route',
    async (n: number) => {
      const { rateLimiter } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      await rateLimiter(request('/api/auth/login', n));
    },
  ],
  [
    'route_service',
    async (n: number) => {
      const { rateLimiterService } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      await rateLimiterService.check(request('/api/x', n), {
        limit: 5,
        window: '1m',
      });
    },
  ],
  [
    'unified',
    async (n: number) => {
      const { unifiedRateLimiter } =
        await import('@/app/api/_lib/middleware/unified-rate-limiter');
      await unifiedRateLimiter(request('/api/auth/login', n));
    },
  ],
] as const;

describe.each(ENTRY_POINTS)(
  'the %s entry point with a failing Redis',
  (label, call) => {
    beforeEach(() => {
      vi.resetModules();
      vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
      vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
    });

    it('counts each IPv4 check once in its own series and logs once', async () => {
      const { redis } = recordingRedis(allFail);
      createRedisClient.mockReset().mockReturnValue(redis);
      const { resetFallbackLog } =
        await import('@/app/api/_lib/middleware/redis-window');
      resetFallbackLog();
      const before = await fallbackValue(label);
      for (let i = 0; i < 3; i += 1) await call(10 + i);
      expect((await fallbackValue(label)) - before).toBe(3);
      expect(fallbackLines()).toHaveLength(1);
    });

    it('keeps the client after a connection error: counted in memory while down, back to Redis once it answers', async () => {
      let down = true;
      const { redis } = recordingRedis(() => (down ? allFail() : ok(1)));
      createRedisClient.mockReset().mockReturnValue(redis);
      await call(20);
      // ioredis reports a lost connection through 'error'; a listener of the limiter must not drop the client
      for (const [event, handler] of redis.on.mock.calls) {
        if (event === 'error')
          (handler as (e: Error) => void)(new Error('ECONNREFUSED'));
      }
      const before = await fallbackValue(label);
      await call(21);
      expect((await fallbackValue(label)) - before).toBe(1);
      down = false;
      const pipelines = redis.pipeline.mock.calls.length;
      await call(22);
      expect(redis.pipeline.mock.calls.length).toBe(pipelines + 1);
      expect((await fallbackValue(label)) - before).toBe(1);
    });
  }
);

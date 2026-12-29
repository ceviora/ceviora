// @vitest-environment node
/**
 * A Redis that stays connected but never answers must not hold the requests: both limiters give their client a
 * `commandTimeout`, and a command that times out sends the check to the in-memory limiter (fail-closed: over the limit
 * is still 429, never open). The fake client below behaves like ioredis 5 with `commandTimeout`: with the option each
 * command of the pipeline is answered with an error in the `exec()` reply after that time; without it the pipeline
 * never settles (as when the host stops answering).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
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

/** A Redis that never replies; `commandTimeout` (when given) turns each command into a "Command timed out" error */
function silentRedis(options: { commandTimeout?: number }) {
  const exec = () =>
    typeof options.commandTimeout === 'number'
      ? new Promise(resolve =>
          setTimeout(
            () =>
              resolve(
                [0, 1, 2, 3].map(() => [new Error('Command timed out'), null])
              ),
            options.commandTimeout
          )
        )
      : new Promise(() => {});
  const pipeline: Record<string, unknown> = { exec: vi.fn(exec) };
  for (const name of ['zremrangebyscore', 'zadd', 'zcard', 'expire']) {
    pipeline[name] = vi.fn(() => pipeline);
  }
  return {
    on: vi.fn(),
    pipeline: vi.fn(() => pipeline),
    zrem: vi.fn(() => new Promise(() => {})),
    disconnect: vi.fn(),
    status: 'ready',
  };
}

const request = () =>
  new NextRequest('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });

/** Runs `call`, lets `ms` of fake time pass, and returns what it settled with (or 'pending') */
async function settleWithin<T>(
  call: () => Promise<T>,
  ms: number
): Promise<{ value: T } | 'pending'> {
  let settled: { value: T } | 'pending' = 'pending';
  void call().then(value => {
    settled = { value };
  });
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

describe('limiters stop waiting for a Redis that does not answer', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    createRedisClient.mockReset();
    createRedisClient.mockImplementation(options => silentRedis(options));
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('gives both limiter clients the same commandTimeout, 300 ms by default', async () => {
    await import('@/app/api/_lib/middleware/rateLimiter');
    await import('@/app/api/_lib/middleware/unified-rate-limiter');
    expect(createRedisClient).toHaveBeenCalledTimes(2);
    for (const [options] of createRedisClient.mock.calls) {
      expect(options).toMatchObject({
        commandTimeout: 300,
        autoResendUnfulfilledCommands: false,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
    }
  });

  it('rateLimiter (login) answers from memory after the timeout, and stays closed over the limit', async () => {
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');

    let settled = false;
    void rateLimiter(request()).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(settled).toBe(false); // still waiting for Redis, not yet timed out
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toBe(true);

    // Past the limit it is 429 (fail-closed), each answer after one timeout
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const outcome = await settleWithin(() => rateLimiter(request()), 301);
      expect(outcome).not.toBe('pending');
      statuses.push(
        outcome === 'pending' ? -1 : (outcome.value?.status ?? 200)
      );
    }
    expect(statuses).toContain(429);
    expect(statuses.at(-1)).toBe(429);
  });

  it('rateLimiterService.check answers from memory after the timeout', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const results: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      const outcome = await settleWithin(
        () => rateLimiterService.check(request(), { limit: 1, window: '1m' }),
        301
      );
      expect(outcome).not.toBe('pending');
      if (outcome !== 'pending') results.push(outcome.value.success);
    }
    expect(results).toEqual([true, false, false]);
  });

  it('unifiedRateLimiter answers from memory after the timeout, and stays closed over the limit', async () => {
    const { unifiedRateLimiter } =
      await import('@/app/api/_lib/middleware/unified-rate-limiter');
    const call = () =>
      unifiedRateLimiter(request(), {
        customLimits: {
          maxRequests: { anonymous: 2, USER: 2, ADMIN: 2 },
        } as never,
      });

    const pending = await settleWithin(call, 299);
    expect(pending).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);

    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const outcome = await settleWithin(call, 301);
      expect(outcome).not.toBe('pending');
      if (outcome !== 'pending') statuses.push(outcome.value?.status ?? 200);
    }
    expect(statuses.at(-1)).toBe(429);
  });

  it('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS sets the time for both limiters', async () => {
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '120');
    await import('@/app/api/_lib/middleware/rateLimiter');
    await import('@/app/api/_lib/middleware/unified-rate-limiter');
    expect(createRedisClient).toHaveBeenCalledTimes(2);
    for (const [options] of createRedisClient.mock.calls) {
      expect(options.commandTimeout).toBe(120);
    }
  });

  it.each(['10s', '-5', '0', '49', '5001', '2.5', 'abc'])(
    'a value that is not accepted (%s) leaves the default of 300 ms, never "no timeout"',
    async raw => {
      vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', raw);
      const { failFastRedisOptions } =
        await import('@/app/api/_lib/middleware/redis-window');
      expect(failFastRedisOptions('x').commandTimeout).toBe(300);
    }
  );

  it('keeps the limits of the value: 50 and 5000 are accepted', async () => {
    const { failFastRedisOptions } =
      await import('@/app/api/_lib/middleware/redis-window');
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '50');
    expect(failFastRedisOptions('x').commandTimeout).toBe(50);
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '5000');
    expect(failFastRedisOptions('x').commandTimeout).toBe(5000);
  });
});

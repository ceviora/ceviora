// @vitest-environment node
/**
 * B3: importing the unified limiter starts no Redis client of rateLimiter.ts. Both modules create a client at import
 * when REDIS_URL is set; the label of each call tells whose it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createRedisClient } = vi.hoisted(() => ({
  createRedisClient: vi.fn(),
}));

vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/config/redis.config')>()),
  createRedisClient,
}));

const labels = () =>
  createRedisClient.mock.calls.map(
    ([options]) => (options as { label?: string } | undefined)?.label
  );

describe('the unified limiter does not start the Redis client of rateLimiter.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    createRedisClient.mockReset().mockImplementation(() => ({
      on: vi.fn(),
      disconnect: vi.fn(),
      status: 'ready',
    }));
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates exactly its own client, and rateLimiter.ts adds the other one', async () => {
    await import('@/app/api/_lib/middleware/unified-rate-limiter');
    expect(labels()).toEqual(['unified-rate-limiter']);

    await import('@/app/api/_lib/middleware/rateLimiter');
    expect(labels()).toContain('rate-limiter');
    expect(labels()).toHaveLength(2);
  });
});

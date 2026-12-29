// @vitest-environment node
/**
 * The Redis clients outside the limiters that sit on a request path: a Redis that does not answer must not hold them.
 * - the account lockout treats a Redis timeout as an unknown state, reported as locked for 60 seconds (fail-closed; the
 *   database is not consulted), and rebuilds the connection after a timeout;
 * - the health check answers unhealthy after a short time and always disconnects its client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findFirst, create, createRedisClient } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  create: vi.fn(async () => ({})),
  createRedisClient: vi.fn(),
}));

vi.mock('@/lib/config/redis.config', () => ({ createRedisClient }));
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    auditLog: { findFirst, create },
    $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** A client that gets no reply: with `commandTimeout` a command fails with ioredis' message after that time */
function silentClient(options: { commandTimeout?: number }) {
  const never = () =>
    typeof options.commandTimeout === 'number'
      ? new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('Command timed out')),
            options.commandTimeout
          )
        )
      : new Promise(() => {});
  return {
    on: vi.fn(),
    once: vi.fn(),
    get: vi.fn(never),
    setex: vi.fn(never),
    del: vi.fn(never),
    ping: vi.fn(never),
    disconnect: vi.fn(),
    status: 'ready',
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  createRedisClient.mockReset();
  createRedisClient.mockImplementation(options => silentClient(options));
  findFirst.mockReset();
  create.mockClear();
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('AccountLockout with a Redis that does not answer', () => {
  it('gives the client the fail-fast options with the limiter timeout', async () => {
    await import('@/app/lib/auth/accountLockout');
    expect(createRedisClient).toHaveBeenCalledWith(
      expect.objectContaining({
        label: 'account-lockout',
        commandTimeout: 300,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        autoResendUnfulfilledCommands: false,
      })
    );
  });

  it('is locked (fail-closed) after the timeout even when the database knows nothing, and rebuilds the connection once', async () => {
    findFirst.mockResolvedValue(null); // the database must not be consulted: it would say "not locked"
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    const lockout = new AccountLockout();
    let result: unknown;
    void lockout.isLocked('user-1').then(value => (result = value));
    await vi.advanceTimersByTimeAsync(299);
    expect(result).toBeUndefined(); // still waiting for Redis
    await vi.advanceTimersByTimeAsync(2);
    expect(result).toMatchObject({ isLocked: true, lockoutDuration: 60_000 });
    expect(findFirst).not.toHaveBeenCalled();
    const client = createRedisClient.mock.results[0]?.value;
    expect(client.disconnect).toHaveBeenCalledWith(true);
  });

  it('does not write the state to the database when the Redis write fails, and the failed attempt is reported as not recorded', async () => {
    findFirst.mockResolvedValue(null);
    const redis = silentClient({ commandTimeout: 300 });
    redis.get.mockResolvedValue(null);
    createRedisClient.mockImplementation(() => redis);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    let done = false;
    void new AccountLockout().recordFailedAttempt('user-1').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(301);
    expect(done).toBe(true);
    const actions = create.mock.calls.map(
      ([arg]) => (arg as { data: { action: string } }).data.action
    );
    expect(actions).not.toContain('LOCKOUT_STATE');
  });

  it('clearLockout does not throw when the del times out, and rebuilds the connection', async () => {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    let done = false;
    void new AccountLockout().clearLockout('user-1', '203.0.113.9').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(301);
    expect(done).toBe(true);
    const client = createRedisClient.mock.results[0]?.value;
    expect(client.disconnect).toHaveBeenCalledWith(true);
  });

  it('keeps using Redis after an error event of the client (a lock in Redis still holds)', async () => {
    findFirst.mockResolvedValue(null);
    const handlers = new Map<string, (error: Error) => void>();
    const redis = silentClient({ commandTimeout: 300 });
    redis.on.mockImplementation((event: string, handler: never) => {
      handlers.set(event, handler);
      return redis;
    });
    redis.get.mockResolvedValue(
      JSON.stringify({
        attempts: 5,
        firstAttempt: Date.now() - 1000,
        lastAttempt: Date.now(),
        lockedUntil: Date.now() + 10 * 60 * 1000,
      })
    );
    createRedisClient.mockImplementation(() => redis);
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');

    handlers.get('error')?.(new Error('read ECONNRESET'));
    const result = await new AccountLockout().isLocked('user-1');

    expect(redis.get).toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(result.lockoutDuration).toBeGreaterThan(60_000);
  });

  it('is locked (fail-closed) when Redis times out, whatever the database does', async () => {
    findFirst.mockRejectedValue(new Error('database down'));
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    let result: unknown;
    void new AccountLockout()
      .isLocked('user-2')
      .then(value => (result = value));
    await vi.advanceTimersByTimeAsync(301);
    expect(result).toMatchObject({ isLocked: true });
  });
});

describe('GET /api/health with a Redis that does not answer', () => {
  it('answers unhealthy after the ping timeout and disconnects the client', async () => {
    const { GET } = await import('@/app/api/health/route');
    let response: Response | undefined;
    void GET().then(value => (response = value));
    await vi.advanceTimersByTimeAsync(900);
    expect(response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(response?.status).toBe(503);
    const body = await response?.json();
    expect(body.services.redis).toEqual({
      status: 'unhealthy',
      error: 'Redis unavailable',
    });
    const options = createRedisClient.mock.calls[0]?.[0];
    expect(options.commandTimeout).toBeGreaterThan(0);
    const client = createRedisClient.mock.results[0]?.value;
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });
});

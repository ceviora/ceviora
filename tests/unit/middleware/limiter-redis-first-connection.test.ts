// @vitest-environment node
/**
 * The first check of a fail-fast Redis client (CRO-2 of chore/smoke-flag-on, decision 01a2738f): the client connects
 * lazily and has no offline queue, so before the fix the first command of a fresh process failed at once ("Stream isn't
 * writeable") while the client was still connecting. The limiters counted that request in memory and reported a
 * fallback (an error log and the fallback metric on every start), and the account lockout read the state as unknown
 * (locked). With a Redis that answers, the first check of each limiter and of the lockout must reach Redis, and nothing
 * may be reported as a fallback. Importing the modules must not connect.
 */
import net from 'node:net';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  capturedClients,
  createFakeRedisServer,
  disconnectCapturedClients,
  until,
} from './fake-redis-server';

markClientIpHeadersTrusted();

vi.mock('@/lib/config/redis.config', async importOriginal => {
  const { withCapturedClients } = await import('./fake-redis-server');
  return withCapturedClients(
    await importOriginal<typeof import('@/lib/config/redis.config')>()
  );
});
vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: vi.fn(async () => ({ ok: false, reason: 'missing' })),
}));
const logged = vi.hoisted(() => ({
  error: [] as string[],
}));
vi.mock('@/app/lib/monitoring/logger', () => {
  const sink = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn((message: string) => logged.error.push(message)),
  };
  return { logger: sink, authLogger: sink };
});

const fake = createFakeRedisServer();
const { state } = fake;

beforeAll(() => fake.start());
afterEach(() => {
  disconnectCapturedClients();
  vi.unstubAllEnvs();
  logged.error.length = 0;
});
afterAll(() => fake.stop());

const request = (path = '/api/auth/login') =>
  new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.20' },
  });

/** A Redis that answers: ZCARD says 2000, over every limit here, so an answer from Redis is a refusal */
function arrange() {
  vi.resetModules();
  fake.reset(false);
  vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
  vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
}

/** The sum of ceviora_rate_limit_fallback_total over its labels (0 before the limiter registered it) */
async function fallbackCount(): Promise<number> {
  const { metricsRegistry } = await import('@/app/lib/monitoring/metrics');
  const metric = metricsRegistry.getSingleMetric(
    'ceviora_rate_limit_fallback_total'
  );
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.reduce((sum, v) => sum + v.value, 0);
}

/** `check()` is true when the request was allowed */
const limiters = [
  {
    name: 'rateLimiter (route)',
    load: async () => {
      const { rateLimiter } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      return () => rateLimiter(request()).then(r => (r?.status ?? 200) !== 429);
    },
  },
  {
    name: 'rateLimiterService',
    load: async () => {
      const { rateLimiterService } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      return () =>
        rateLimiterService
          .check(request(), { limit: 1000, window: '1m' })
          .then(result => result.success);
    },
  },
  {
    name: 'unifiedRateLimiter',
    load: async () => {
      const { unifiedRateLimiter } =
        await import('@/app/api/_lib/middleware/unified-rate-limiter');
      return () =>
        unifiedRateLimiter(request(), {
          customLimits: {
            maxRequests: { anonymous: 1000, USER: 1000, ADMIN: 1000 },
          } as never,
        }).then(response => (response?.status ?? 200) !== 429);
    },
  },
];

describe.each(limiters)('the first check of $name', ({ load }) => {
  it('does not connect on import', async () => {
    arrange();
    await load();
    expect(state.connections).toBe(0);
  });

  it('reaches Redis (refused by its count), with no fallback reported', async () => {
    arrange();
    const check = await load();
    const before = await fallbackCount();
    expect(await check()).toBe(false);
    expect(state.received.some(c => c.name.toLowerCase() === 'zadd')).toBe(
      true
    );
    expect(await fallbackCount()).toBe(before);
    expect(logged.error).toEqual([]);
  }, 15000);

  it('shares one connection between checks sent before it is ready, and Redis counts them all', async () => {
    arrange();
    const check = await load();
    const answers = await Promise.all(Array.from({ length: 20 }, check));
    expect(answers.every(allowed => allowed === false)).toBe(true);
    expect(state.connections).toBe(1);
    expect(capturedClients()).toHaveLength(1);
    expect(logged.error).toEqual([]);
  }, 15000);
});

describe('the first read of the account lockout', () => {
  it('reaches Redis: no lock is reported when Redis holds no state', async () => {
    arrange();
    state.getValue = null;
    const { getAccountLockout } = await import('@/app/lib/auth/accountLockout');
    const result = await getAccountLockout().isLocked('user-first-read');
    expect(result.isLocked).toBe(false);
    expect(state.received.some(c => c.name.toLowerCase() === 'get')).toBe(true);
    expect(logged.error).toEqual([]);
  }, 15000);
});

describe('the first check when Redis does not answer at start', () => {
  const TIMEOUT_MS = 120;
  const check = async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    return rateLimiterService
      .check(request(), { limit: 1, window: '1m' })
      .then(result => result.success);
  };

  it('nothing listens: answered from memory at once and reported, and the limit still holds', async () => {
    vi.resetModules();
    const closed = net.createServer();
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as net.AddressInfo;
    await new Promise<void>(resolve => closed.close(() => resolve()));
    vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${port}`);
    // A long cap: a refused connection must end the wait long before it
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '4000');
    const before = await fallbackCount();
    const started = Date.now();
    expect(await check()).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await fallbackCount()).toBe(before + 1);
    expect(await check()).toBe(false); // the second request is over the limit of 1, counted in memory
  }, 15000);

  it('accepts but never answers the handshake: the first check waits up to the cap, the next does not wait', async () => {
    vi.resetModules();
    const sockets = new Set<net.Socket>();
    const mute = net.createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>(resolve => mute.listen(0, '127.0.0.1', resolve));
    const { port } = mute.address() as net.AddressInfo;
    try {
      vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${port}`);
      vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', String(TIMEOUT_MS));
      const started = Date.now();
      const answers = await Promise.all([check(), check(), check()]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
      // All three were counted (in memory): one allowed, two over the limit
      expect(answers.filter(Boolean)).toHaveLength(1);
      // The first attempt is over: a later check does not wait again (no first connection to wait for)
      const { firstConnection } =
        await import('@/app/api/_lib/middleware/redis-window');
      expect(firstConnection(capturedClients()[0]!)).toBeNull();
      expect(await check()).toBe(false);
    } finally {
      disconnectCapturedClients();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => mute.close(() => resolve()));
    }
  }, 15000);

  it('answers the handshake, then is silent: the first check times out and the connection is rebuilt', async () => {
    vi.resetModules();
    fake.reset(true);
    vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', String(TIMEOUT_MS));
    const started = Date.now();
    expect(await check()).toBe(true); // counted in memory after the timeout
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
    // The first ready is not taken for a newer connection: the timeout drops the silent connection and a new one is made
    await until(() => state.connections >= 2);
    // One rebuild for the one timeout, not a loop of reconnections while no check comes
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(state.connections).toBe(2);
  }, 15000);
});

describe('firstConnection', () => {
  it('the cap ends the wait when the connection attempt never settles (a Redis host that drops the SYN)', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '200');
      const { firstConnection } =
        await import('@/app/api/_lib/middleware/redis-window');
      const client = {
        status: 'wait',
        connect: () => new Promise<void>(() => {}),
      } as never;
      let settled = false;
      void firstConnection(client)!.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(199);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never throws: a client whose connect throws is answered as if it were connecting', async () => {
    const { firstConnection } =
      await import('@/app/api/_lib/middleware/redis-window');
    const client = {
      status: 'wait',
      connect: () => {
        throw new Error('boom');
      },
    } as never;
    expect(firstConnection(client)).toBeNull();
  });

  it('waits only for a client that has never connected', async () => {
    const { firstConnection } =
      await import('@/app/api/_lib/middleware/redis-window');
    for (const status of [
      'connecting',
      'connect',
      'ready',
      'reconnecting',
      'end',
      'close',
    ]) {
      expect(firstConnection({ status, connect: vi.fn() } as never)).toBeNull();
    }
  });
});

describe('the ready times of a fail-fast client (a timeout right after a ready)', () => {
  async function client() {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
    const { createFailFastRedisClient, reconnectAfterTimeout } =
      await import('@/app/api/_lib/middleware/redis-window');
    const redis = createFailFastRedisClient('first-ready-test');
    Object.defineProperty(redis, 'status', {
      value: 'ready',
      configurable: true,
    });
    const disconnect = vi
      .spyOn(redis, 'disconnect')
      .mockImplementation(() => {});
    const timedOut = () =>
      reconnectAfterTimeout(redis, new Error('Command timed out'));
    return { redis, disconnect, timedOut };
  }

  it('the first ready: a timeout right after it drops the connection (there is no older connection to blame)', async () => {
    const { redis, disconnect, timedOut } = await client();
    redis.emit('ready');
    timedOut();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("a later ready: a timeout right after it is the old connection's and is left alone", async () => {
    const { redis, disconnect, timedOut } = await client();
    redis.emit('ready');
    redis.emit('ready');
    timedOut();
    expect(disconnect).not.toHaveBeenCalled();
  });
});

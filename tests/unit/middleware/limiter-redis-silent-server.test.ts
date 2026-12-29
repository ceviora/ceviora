// @vitest-environment node
/**
 * The real ioredis client (through createRedisClient) against a TCP server that answers the handshake and then stays
 * silent: the check of each limiter ends after commandTimeout and counts in memory, the connection is rebuilt (so the
 * command queue does not grow and the next checks are not slow), a command that was not answered is not sent again on
 * the new connection, and when the server answers again the limiter goes back to Redis. Real timers and a short
 * timeout (the setting is the environment variable), because ioredis owns the timers here.
 */
import type { Redis } from 'ioredis';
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
  untilRefusedByRedis,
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
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const fake = createFakeRedisServer();
const { state } = fake;

beforeAll(() => fake.start());
afterEach(() => {
  disconnectCapturedClients();
  vi.unstubAllEnvs();
});
afterAll(() => fake.stop());

const request = () =>
  new NextRequest('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });

const TIMEOUT_MS = 60;

function arrange() {
  vi.resetModules();
  fake.reset(true);
  vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
  vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
  vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', String(TIMEOUT_MS));
}

/** The limiters under test: `check(limit)` is true when the request was allowed */
const limiters = [
  {
    name: 'rateLimiterService',
    load: async () => {
      const { rateLimiterService } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      return (limit: number) =>
        rateLimiterService
          .check(request(), { limit, window: '1m' })
          .then(result => result.success);
    },
  },
  {
    name: 'unifiedRateLimiter',
    load: async () => {
      const { unifiedRateLimiter } =
        await import('@/app/api/_lib/middleware/unified-rate-limiter');
      return (limit: number) =>
        unifiedRateLimiter(request(), {
          customLimits: {
            maxRequests: { anonymous: limit, USER: limit, ADMIN: limit },
          } as never,
        }).then(response => (response?.status ?? 200) !== 429);
    },
  },
];

describe.each(limiters)(
  '$name against a Redis that goes silent',
  ({ load }) => {
    /** Starts the client (connect it directly, so that the check sent while it connects fails at once and is counted in memory, as before the first check waited for the connection) and waits until it is ready */
    async function ready(check: (limit: number) => Promise<boolean>) {
      void capturedClients()[0]
        ?.connect()
        .catch(() => {});
      await check(1000);
      await until(() => capturedClients()[0]?.status === 'ready');
    }

    it('ends after the timeout and counts in memory, so a request over the limit is refused', async () => {
      arrange();
      const check = await load();
      await ready(check);

      const started = Date.now();
      const first = await check(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
      // The warm-up check already used the one request of the limit (in memory): all of these are refused
      expect([first, await check(1), await check(1)]).toEqual([
        false,
        false,
        false,
      ]);
    }, 15000);

    it('rebuilds the connection: the next checks are fast, the queue is empty, and an unanswered ZADD is not sent again', async () => {
      arrange();
      const check = await load();
      await ready(check);
      const client = capturedClients()[0] as Redis & {
        commandQueue: { length: number };
        prevCommandQueue?: unknown;
      };

      // The first timeout
      expect(await check(1000)).toBe(true);
      const staleMembers = state.received
        .filter(command => command.name === 'ZADD' && command.conn === 1)
        .map(command => command.args[2]);
      expect(staleMembers.length).toBeGreaterThan(0);

      // The connection is dropped and rebuilt; while it is not ready a check does not wait for the timeout
      await until(() => client.status !== 'ready');
      const started = Date.now();
      expect(await check(1000)).toBe(true);
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS / 2);

      // The new connection starts with an empty queue (the old one is dropped, not resent)
      await until(() => client.status === 'ready');
      expect(client.commandQueue.length).toBe(0);
      expect(client.prevCommandQueue ?? null).toBeNull();

      // The server stays silent after it reconnects: one more timeout, a new rebuild, and still no growth
      expect(await check(1000)).toBe(true);
      await until(() => client.status === 'ready' && state.connections >= 3);
      expect(client.commandQueue.length).toBe(0);

      // Nothing that was sent before the reconnect reached a later connection
      const later = state.received.filter(
        command => command.name === 'ZADD' && command.conn > 1
      );
      for (const command of later) {
        expect(staleMembers).not.toContain(command.args[2]);
      }
    }, 20000);

    it('goes back to Redis when the server answers again', async () => {
      arrange();
      const check = await load();
      await ready(check);
      expect(await check(1000)).toBe(true); // timed out: memory allows it

      state.frozen = false;
      // Redis' answer (a count of 2000) refuses a limit of 1000; memory would allow it
      await until(() => capturedClients()[0]?.status === 'ready');
      expect(await untilRefusedByRedis(check, 5000)).toBe(true);
    }, 20000);
  }
);

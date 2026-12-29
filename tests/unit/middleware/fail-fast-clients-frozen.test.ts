// @vitest-environment node
/**
 * Every fail-fast Redis client of the request path (the route limiter, the unified limiter, the account lockout) is made
 * by `createFailFastRedisClient`, which also tracks when the client became ready. The test runs the same pause against
 * each: a pause of 1 s with ~100 requests a second, then the thaw. A command sent before a reconnect keeps its timer, so
 * it times out after the new connection is ready; that timeout must not drop the new connection. At most two closes
 * over the whole run: the one in the pause, and the one after it for the commands sent while it was frozen.
 */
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
  settle,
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
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    auditLog: {
      findFirst: vi.fn(),
      create: vi.fn(async () => ({})),
    },
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  authLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const fake = createFakeRedisServer({ allowHalfOpen: true });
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
    headers: { 'x-forwarded-for': '203.0.113.12' },
  });

/** `probe()` sends one request through the component; `answeredByRedis` is true when Redis, not the fallback, answered */
interface Subject {
  name: string;
  load: () => Promise<{
    probe: () => Promise<unknown>;
    answeredByRedis: () => Promise<boolean>;
  }>;
}

const subjects: Subject[] = [
  {
    name: 'rateLimiterService',
    load: async () => {
      const { rateLimiterService } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      const probe = () =>
        rateLimiterService.check(request(), { limit: 1000, window: '1m' });
      // The fake's count (2000) refuses a limit of 1000; the in-memory fallback allows it
      return { probe, answeredByRedis: async () => !(await probe()).success };
    },
  },
  {
    name: 'unifiedRateLimiter',
    load: async () => {
      vi.stubEnv('UNIFIED_RATE_LIMITING', 'true');
      const { unifiedRateLimiter } =
        await import('@/app/api/_lib/middleware/unified-rate-limiter');
      const probe = () =>
        unifiedRateLimiter(request(), {
          customLimits: {
            maxRequests: { anonymous: 1000, USER: 1000, ADMIN: 1000 },
          } as never,
        });
      return {
        probe,
        answeredByRedis: async () => (await probe())?.status === 429,
      };
    },
  },
  {
    name: 'AccountLockout.isLocked',
    load: async () => {
      const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
      const lockout = new AccountLockout();
      const probe = () => lockout.isLocked('user-1');
      // No value for the key: Redis answers "not locked"; an unknown state is reported as locked
      return {
        probe,
        answeredByRedis: async () => !(await probe()).isLocked,
      };
    },
  },
];

describe.each(subjects)('$name through a pause of the Redis', ({ load }) => {
  it('closes the connection at most twice over a pause and its end, and goes back to Redis', async () => {
    vi.resetModules();
    fake.reset(true);
    vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
    vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', '400');
    const { probe, answeredByRedis } = await load();
    void capturedClients()[0]
      ?.connect()
      .catch(() => {}); // connect it directly, so that the check sent while it connects fails at once and is counted in memory, as before the first check waited for the connection
    await probe();
    await until(() => capturedClients()[0]?.status === 'ready');
    const client = capturedClients()[0]!;
    let closes = 0;
    client.on('close', () => (closes += 1));

    const timer = setInterval(() => void probe(), 10);
    try {
      await settle(1000);
      state.frozen = false;
      await settle(1500);
    } finally {
      clearInterval(timer);
    }
    let back = false;
    const end = Date.now() + 5000;
    while (!back && Date.now() < end) {
      back = await answeredByRedis();
      if (!back) await settle(20);
    }
    expect(back).toBe(true);
    expect(closes).toBeLessThanOrEqual(2);
  }, 30000);
});

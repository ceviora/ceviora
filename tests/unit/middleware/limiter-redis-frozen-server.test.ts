// @vitest-environment node
/**
 * A Redis process that is frozen (SIGSTOP, a paused container, a frozen VM): the kernel still acknowledges the packets,
 * but nothing reads the socket, nothing answers, and a FIN is not answered with a close. The fake server (see
 * fake-redis-server.ts) is that: `allowHalfOpen`, it answers the handshake and then does nothing at all, not even on
 * `end`. After a timeout the client calls `disconnect(true)`, and ioredis destroys the stream that the FIN did not close
 * after `disconnectTimeout` (100 ms here; its default is 2 s), so the client leaves `ready`, reconnects, and the checks
 * in between do not wait. `socketTimeout` is not used (ioredis does not clear its timer at close, so an old connection's
 * timer could destroy the new one): one test pins that a connection is not broken after a pause. A server that answers
 * promptly is not cut, and a timeout of the previous connection does not drop the new one.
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
  settle,
  until,
  untilRefusedByRedis,
} from './fake-redis-server';

markClientIpHeadersTrusted();

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));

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
  prisma: { auditLog: { findFirst, create: vi.fn(async () => ({})) } },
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
    headers: { 'x-forwarded-for': '203.0.113.11' },
  });

type Inspected = Redis & {
  commandQueue: { length: number };
  offlineQueue: { length: number };
};
const firstClient = () => capturedClients()[0] as Inspected;

function arrangeEnv(timeoutMs: number, frozen: boolean) {
  vi.resetModules();
  fake.reset(frozen);
  findFirst.mockReset();
  vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${fake.port}`);
  vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', String(timeoutMs));
}

async function arrange(frozen: boolean, timeoutMs = 60) {
  arrangeEnv(timeoutMs, frozen);
  const { rateLimiterService } =
    await import('@/app/api/_lib/middleware/rateLimiter');
  const check = (limit: number) =>
    rateLimiterService
      .check(request(), { limit, window: '1m' })
      .then(result => result.success);
  void firstClient()
    ?.connect()
    .catch(() => {}); // connect it directly, so that the check sent while it connects fails at once and is counted in memory, as before the first check waited for the connection
  await check(1000);
  await until(() => firstClient()?.status === 'ready');
  return check;
}

const lockedState = () =>
  JSON.stringify({
    attempts: 5,
    firstAttempt: Date.now() - 1000,
    lastAttempt: Date.now(),
    lockedUntil: Date.now() + 10 * 60 * 1000,
  });

describe('a frozen Redis (accepts, answers the handshake, then does nothing, and ignores a FIN)', () => {
  it('is left by the client within a bounded time, and the checks after that do not wait', async () => {
    // A 1 s Redis timeout, far above the 200 ms bound below: "does not wait" stays apart from "waits for the timeout"
    // even when the machine is loaded (User approval 2026-12-12, decision 01a2671f)
    const check = await arrange(true, 1000);
    const client = firstClient();

    expect(await check(1000)).toBe(true); // times out; memory counts it
    // The stream is destroyed soon after the disconnect (disconnectTimeout), not left in `ready` for 2 s or for good
    await until(() => client.status !== 'ready', 600);

    const started = Date.now();
    expect(await check(1000)).toBe(true); // while it is not ready: memory at once
    expect(Date.now() - started).toBeLessThan(200);
  }, 20000);

  it('does not let the queues grow over repeated timeouts, and comes back to Redis when it thaws', async () => {
    const check = await arrange(true);
    const client = firstClient();

    for (let round = 0; round < 3; round++) {
      await check(1000); // a timeout when the client is ready, an instant fallback otherwise
      await until(() => client.status !== 'ready', 4000);
      await until(() => client.status === 'ready', 4000);
      expect(client.commandQueue.length).toBe(0);
      expect(client.offlineQueue.length).toBe(0);
    }
    expect(state.connections).toBeGreaterThanOrEqual(4);

    state.frozen = false;
    expect(await untilRefusedByRedis(check, 6000)).toBe(true);
  }, 40000);

  it('leaves `ready` after each of two timeouts with a recovery between them (the guard against a second disconnect is released)', async () => {
    const check = await arrange(true);
    const client = firstClient();

    for (let round = 0; round < 2; round++) {
      await check(1000); // the timeout
      const timedOut = Date.now();
      await until(() => client.status !== 'ready', 200);
      expect(Date.now() - timedOut).toBeLessThan(200);

      // Recovery: the server answers, the client is ready and Redis counts again
      state.frozen = false;
      await until(() => client.status === 'ready', 4000);
      expect(await untilRefusedByRedis(check, 4000)).toBe(true);
      await settle(100); // longer than the command timeout: a later timeout is a new one
      state.frozen = true;
    }
  }, 40000);

  it('closes the connection at most twice over a pause and its end (a timeout of the old connection does not drop the new one)', async () => {
    // ~100 checks a second for a pause of 1 s. Commands sent before a reconnect keep their timers, so they time out
    // after the new connection is ready; that must not drop the new connection
    const check = await arrange(true, 400);
    const client = firstClient();
    let closes = 0;
    client.on('close', () => (closes += 1));
    const timer = setInterval(() => void check(1000), 10);
    try {
      await settle(1000);
      state.frozen = false;
      await settle(1500); // longer than the command timeout
    } finally {
      clearInterval(timer);
    }
    // Back on Redis (a count of 2000 refuses a limit of 1000), with at most the one close that the thaw itself needs
    expect(await untilRefusedByRedis(check, 4000)).toBe(true);
    // One close in the pause (the first timeout) and one after it (the commands sent while it was frozen time out): a
    // timeout of the first connection's commands, after the second is ready, must not add one
    expect(closes).toBeLessThanOrEqual(2);
  }, 30000);

  it('does not break a new connection after a pause, and does not cut a Redis that answers promptly', async () => {
    const check = await arrange(true);
    const client = firstClient();
    let errors = 0;
    client.on('error', () => (errors += 1));

    await check(1000); // the one delayed answer: a timeout, then the connection is rebuilt
    state.frozen = false;
    await until(
      () => state.connections >= 2 && client.status === 'ready',
      4000
    );
    const connections = state.connections;
    const started = Date.now();
    const answers: boolean[] = [];
    while (Date.now() - started < 1500) {
      answers.push(await check(1000));
      await settle(100);
    }
    expect(answers.every(allowed => allowed === false)).toBe(true); // each answer came from Redis
    expect(state.connections).toBe(connections);
    expect(errors).toBe(0);
  }, 15000);
});

describe('the account lockout against a frozen Redis', () => {
  async function load() {
    const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
    return new AccountLockout();
  }

  it('a `del` that times out rebuilds the connection', async () => {
    arrangeEnv(60, true);
    const lockout = await load();
    await lockout.clearLockout('user-1'); // starts the connection: waits for it, then the `del` gets no reply and times out
    await until(() => firstClient()?.status === 'ready');

    await lockout.clearLockout('user-1'); // the `del` times out and is logged
    await until(() => firstClient().status !== 'ready', 600);
  }, 15000);

  it('reads Redis again 2 s after a pause of more than 500 ms (it does not stay on the database)', async () => {
    arrangeEnv(60, true);
    const lockout = await load();
    await lockout.isLocked('user-1'); // starts the connection: waits for it, then the read gets no reply and times out
    await until(() => firstClient()?.status === 'ready');

    // During the pause the state is unknown: locked for 60 s, and the database is not asked
    const during = await lockout.isLocked('user-1');
    expect(during).toMatchObject({ isLocked: true, lockoutDuration: 60_000 });
    await settle(600);

    state.getValue = lockedState();
    state.frozen = false;
    await settle(2000);
    const after = await lockout.isLocked('user-1');
    expect(after.isLocked).toBe(true);
    expect(after.lockoutDuration).toBeGreaterThan(60_000); // the lock read from Redis (about 10 minutes)
    expect(findFirst).not.toHaveBeenCalled();
  }, 20000);
});

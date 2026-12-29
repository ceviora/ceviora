// @vitest-environment node
/**
 * The account lockout on a fresh process (SEC-1 / CRO-1 of fix/limiter-first-connection, decision 01a2738f): every
 * Redis operation of the lockout (the read, the write of a failed attempt, the clear) waits for the first connection
 * of its client, up to the command timeout. With a Redis that answers, the first operation reaches Redis and nothing
 * is logged as an error; with a Redis that is down or does not answer, the first read is "unknown" and reported as
 * locked (fail-closed), without asking the database.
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
import {
  createFakeRedisServer,
  disconnectCapturedClients,
} from '../middleware/fake-redis-server';

vi.mock('@/lib/config/redis.config', async importOriginal => {
  const { withCapturedClients } =
    await import('../middleware/fake-redis-server');
  return withCapturedClients(
    await importOriginal<typeof import('@/lib/config/redis.config')>()
  );
});
const findFirst = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    auditLog: {
      findFirst,
      count: vi.fn(async () => 0),
      create: vi.fn(async () => ({})),
    },
  },
}));
const logged = vi.hoisted(() => ({ error: [] as string[] }));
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
  findFirst.mockClear();
});
afterAll(() => fake.stop());

async function load(url: string, timeoutMs = 120) {
  vi.resetModules();
  vi.stubEnv('REDIS_URL', url);
  vi.stubEnv('RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS', String(timeoutMs));
  const { AccountLockout } = await import('@/app/lib/auth/accountLockout');
  return new AccountLockout();
}

const names = () => state.received.map(command => command.name);

describe('the first operation of the account lockout, with a Redis that answers', () => {
  it('clearLockout first: the DEL reaches Redis and nothing is logged as an error', async () => {
    fake.reset(false);
    const lockout = await load(`redis://127.0.0.1:${fake.port}`);
    await lockout.clearLockout('user-clear-first');
    expect(names()).toContain('DEL');
    expect(logged.error).toEqual([]);
  }, 15000);

  it('recordFailedAttempt first: the state is read and written in Redis, and the account is not locked', async () => {
    fake.reset(false);
    state.getValue = null;
    const lockout = await load(`redis://127.0.0.1:${fake.port}`);
    const result = await lockout.recordFailedAttempt('user-record-first');
    expect(result.isLocked).toBe(false);
    expect(names()).toEqual(expect.arrayContaining(['GET', 'SETEX']));
    expect(logged.error).toEqual([]);
  }, 15000);
});

describe('the first read of the account lockout, with a Redis that does not answer', () => {
  async function closedPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>(resolve => server.close(() => resolve()));
    return port;
  }

  async function muteServer() {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      port: (server.address() as net.AddressInfo).port,
      async close() {
        disconnectCapturedClients();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      },
    };
  }

  it('nothing listens: isLocked reports locked for the unknown state, without asking the database', async () => {
    const lockout = await load(`redis://127.0.0.1:${await closedPort()}`);
    expect(await lockout.isLocked('user-down')).toMatchObject({
      isLocked: true,
      lockoutDuration: 60_000,
    });
    expect(findFirst).not.toHaveBeenCalled();
  }, 15000);

  it('the handshake gets no answer: isLocked waits up to the cap, then reports locked', async () => {
    const mute = await muteServer();
    try {
      const lockout = await load(`redis://127.0.0.1:${mute.port}`);
      const started = Date.now();
      expect(await lockout.isLocked('user-mute')).toMatchObject({
        isLocked: true,
        lockoutDuration: 60_000,
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(115);
      expect(findFirst).not.toHaveBeenCalled();
    } finally {
      await mute.close();
    }
  }, 15000);

  it('the handshake gets no answer: recordFailedAttempt reports locked for the unknown state, without asking the database', async () => {
    const mute = await muteServer();
    try {
      const lockout = await load(`redis://127.0.0.1:${mute.port}`);
      expect(
        await lockout.recordFailedAttempt('user-mute-record')
      ).toMatchObject({
        isLocked: true,
        lockoutDuration: 60_000,
      });
      expect(findFirst).not.toHaveBeenCalled();
    } finally {
      await mute.close();
    }
  }, 15000);
});

/**
 * Not a test: the fake Redis server and the helpers shared by the tests that run a real ioredis client against it
 * (limiter-redis-silent-server, limiter-redis-frozen-server). It lives next to them, not in tests/helpers (which is a
 * definition of the gate).
 *
 * The server always answers the handshake (INFO for the ready check, CLIENT SETINFO). Other commands are answered only
 * when `state.frozen` is false. With `allowHalfOpen` it also never closes a socket, not even after a FIN from the
 * client: a Redis process that is frozen (SIGSTOP, a paused container) behaves like this.
 */
import net from 'node:net';
import type { Redis } from 'ioredis';

export interface ReceivedCommand {
  /** The number of the connection that carried it (1 for the first) */
  conn: number;
  name: string;
  args: string[];
}

export interface FakeRedisState {
  /** True: only the handshake is answered */
  frozen: boolean;
  connections: number;
  received: ReceivedCommand[];
  /** The reply of ZCARD while not frozen: over every limit used in the tests, so a Redis answer is a refusal */
  count: number;
  /** The reply of GET while not frozen (null = no value) */
  getValue: string | null;
}

export interface FakeRedisServer {
  state: FakeRedisState;
  readonly port: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Back to the starting state (frozen or not as given, no connections, nothing received) */
  reset(frozen: boolean): void;
}

export function createFakeRedisServer(
  options: { allowHalfOpen?: boolean } = {}
): FakeRedisServer {
  const state: FakeRedisState = {
    frozen: true,
    connections: 0,
    received: [],
    count: 2000,
    getValue: null,
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer(
    { allowHalfOpen: options.allowHalfOpen ?? false },
    socket => {
      const conn = ++state.connections;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.on('end', () => {}); // with allowHalfOpen, a FIN from the client is not answered
      socket.on('data', chunk => {
        for (const command of chunk.toString('utf8').split(/\*\d+\r\n/)) {
          const tokens = [...command.matchAll(/\$\d+\r\n([^\r]*)\r\n/g)].map(
            match => match[1] as string
          );
          const [first, ...args] = tokens;
          if (!first) continue;
          const name = first.toUpperCase();
          state.received.push({ conn, name, args });
          if (name === 'INFO') socket.write('$9\r\nloading:0\r\n');
          else if (name === 'CLIENT') socket.write('+OK\r\n');
          else if (state.frozen) continue;
          else if (name === 'ZCARD') socket.write(`:${state.count}\r\n`);
          else if (name === 'GET') {
            const value = state.getValue;
            socket.write(
              value === null
                ? '$-1\r\n'
                : `$${Buffer.byteLength(value)}\r\n${value}\r\n`
            );
          } else socket.write(':1\r\n');
        }
      });
    }
  );
  let port = 0;
  return {
    state,
    get port() {
      return port;
    },
    async start() {
      await new Promise<void>(resolve =>
        server.listen(0, '127.0.0.1', resolve)
      );
      port = (server.address() as net.AddressInfo).port;
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
    reset(frozen) {
      state.frozen = frozen;
      state.connections = 0;
      state.received = [];
      state.getValue = null;
    },
  };
}

export const settle = (ms: number) =>
  new Promise(resolve => setTimeout(resolve, ms));

export async function until(
  condition: () => boolean,
  ms = 5000
): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await settle(10);
  }
}

/**
 * Calls `check(1000)` until Redis answers it (the fake's count of 2000 refuses a limit of 1000; the in-memory fallback
 * would allow it). True when that happened within `ms`.
 */
export async function untilRefusedByRedis(
  check: (limit: number) => Promise<boolean>,
  ms = 5000
): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await check(1000))) return true;
    await settle(20);
  }
  return false;
}

// On globalThis: vi.resetModules() makes a new instance of this file for the code under test, and the test must see
// the clients that instance made
const CLIENTS_KEY = Symbol.for('ceviora.fakeRedisServer.clients');
export function capturedClients(): Redis[] {
  const holder = globalThis as Record<symbol, unknown>;
  return (holder[CLIENTS_KEY] ??= []) as Redis[];
}

/** For `vi.mock('@/lib/config/redis.config', ...)`: the real module, with every client it makes remembered */
export function withCapturedClients<
  T extends { createRedisClient: (...args: never[]) => Redis },
>(actual: T): T {
  return {
    ...actual,
    createRedisClient: (...args: never[]) => {
      const client = actual.createRedisClient(...args);
      capturedClients().push(client);
      return client;
    },
  };
}

/** Disconnect and forget the captured clients (for afterEach) */
export function disconnectCapturedClients(): void {
  for (const client of capturedClients().splice(0)) client.disconnect();
}

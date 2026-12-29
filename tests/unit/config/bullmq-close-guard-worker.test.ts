// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { Queue, Worker } from 'bullmq';
import { guardBullmqClose } from '@/lib/config/bullmq-close-guard';

// Port 1 refuses connections; retryStrategy 1 ms keeps the connect attempt racing with close()
const connection = {
  host: '127.0.0.1',
  port: 1,
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: () => 1,
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

type Closable = { close(...a: never[]): Promise<void> };

// Mirrors the Queue test: close while a connect attempt is in flight, then let the attempt end
async function closeSequentially(
  create: (n: number) => Closable & {
    on(event: 'error', listener: () => void): unknown;
  },
  guard: boolean
): Promise<void> {
  for (let n = 0; n < 30; n++) {
    const raw = create(n);
    const instance = guard ? guardBullmqClose(raw) : raw;
    // an application `error` listener exists while in use, as in production
    instance.on('error', () => undefined);
    await delay(20 + ((n * 7) % 13));
    await instance.close().catch(() => undefined);
    await delay(30);
  }
}

async function closeMany(guard: boolean): Promise<void> {
  await Promise.all([
    closeSequentially(
      n =>
        new Worker(`guard-worker-${n}`, async () => undefined, { connection }),
      guard
    ),
    // QueueEvents is out of scope here: while Redis is unreachable its close() waits on `await this.client` (BullMQ
    // 5.81.5) and never closes the connection, so the race does not happen and nothing could be verified.
    closeSequentially(
      n => new Queue(`guard-queue-${n}`, { connection }),
      guard
    ),
  ]);
  await delay(300); // the late rejection arrives after the connect attempt ends
}

describe('guardBullmqClose with Worker / QueueEvents / Queue on a closed port', () => {
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    unhandled.length = 0;
  });

  it('leaves no unhandled rejection when closing many while still connecting', async () => {
    process.on('unhandledRejection', onUnhandled);
    await closeMany(true);
    expect(unhandled).toEqual([]);
  }, 60_000);

  it('passes close() arguments through (Worker.close(force))', async () => {
    const seen: unknown[][] = [];
    const guarded = guardBullmqClose({
      close: async (...args: unknown[]) => {
        seen.push(args);
      },
    } as { close(...a: never[]): Promise<void> });
    await (guarded.close as (...a: unknown[]) => Promise<void>)(true);
    expect(seen).toEqual([[true]]);
  });

  it('protects the first connection as soon as it has closed, while the second is still being awaited', async () => {
    const makeConnection = (waitMs: number) => {
      const emitter = new EventEmitter() as EventEmitter & {
        close: () => Promise<void>;
      };
      emitter.close = async () => {
        await delay(waitMs);
        emitter.removeAllListeners(); // what RedisConnection.close() does
      };
      return emitter;
    };
    const blocking = makeConnection(5);
    const main = makeConnection(80);
    const fake = {
      connection: main,
      blockingConnection: blocking,
      // like Worker.close(): the blocking connection first, then the main one, one after the other
      close: async () => {
        await blocking.close();
        await main.close();
      },
    };
    guardBullmqClose(fake);

    const closing = fake.close();
    await delay(40); // blocking has closed, main is still being waited for
    expect(blocking.listenerCount('error')).toBeGreaterThan(0);
    expect(() => blocking.emit('error', new Error('late'))).not.toThrow();
    await closing;
    expect(main.listenerCount('error')).toBeGreaterThan(0);
  });

  it('keeps an error listener on both connections of a worker-like object', async () => {
    const connectionA = new EventEmitter();
    const blocking = new EventEmitter();
    const fake = {
      connection: connectionA,
      blockingConnection: blocking,
      close: async () => {
        connectionA.removeAllListeners();
        blocking.removeAllListeners();
      },
    };
    guardBullmqClose(fake);
    await fake.close();
    expect(connectionA.listenerCount('error')).toBeGreaterThan(0);
    expect(blocking.listenerCount('error')).toBeGreaterThan(0);
  });
});

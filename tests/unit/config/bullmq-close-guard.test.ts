// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { Queue } from 'bullmq';
import { guardQueueClose } from '@/lib/config/bullmq-close-guard';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('guardQueueClose', () => {
  it('keeps an error listener on the connection after close() returns and after it settles', async () => {
    const connection = new EventEmitter();
    const fake = {
      connection,
      close: async () => {
        connection.removeAllListeners(); // what RedisConnection.close() does
      },
    };
    guardQueueClose(fake);

    const closing = fake.close();
    expect(connection.listenerCount('error')).toBe(1);
    // the late error that used to be thrown out of init()'s catch handler
    expect(() => connection.emit('error', new Error('late'))).not.toThrow();
    await closing;
    expect(connection.listenerCount('error')).toBeGreaterThan(0);
  });

  it('passes the close() result through, including a rejection', async () => {
    const failing = guardQueueClose({
      close: async () => {
        throw new Error('close failed');
      },
    });
    await expect(failing.close()).rejects.toThrow('close failed');
  });

  it('does not fail for a queue without a connection field', async () => {
    const plain = guardQueueClose({ close: async () => undefined });
    await expect(plain.close()).resolves.toBeUndefined();
  });

  it('leaves no unhandled error when real queues are closed while connecting to a closed port', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let i = 0; i < 40; i += 1) {
        const queue = guardQueueClose(
          new Queue(`close-guard-${i}`, {
            connection: {
              host: '127.0.0.1',
              port: 1,
              maxRetriesPerRequest: null,
              enableReadyCheck: false,
              retryStrategy: () => 1, // a connect attempt is almost always in flight
            },
          })
        );
        queue.on('error', () => undefined);
        await delay(20 + ((i * 7) % 13));
        void queue.close().catch(() => undefined);
        await delay(30);
      }
      await delay(300);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  }, 20_000);
});

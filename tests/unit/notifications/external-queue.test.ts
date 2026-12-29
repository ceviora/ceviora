// @vitest-environment node
/**
 * ADR-0031 section 4: the `external-notify` queue is built on first use (importing connects to nothing), with the
 * shared BullMQ connection, and a connection error is logged once per distinct message.
 */
import { describe, expect, it, vi } from 'vitest';

const made = vi.hoisted(() => ({
  queues: [] as Array<{
    name: string;
    options: unknown;
    handlers: Record<string, (e: Error) => void>;
    addBulk: ReturnType<typeof vi.fn>;
    closeCalls: number;
  }>,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    handlers: Record<string, (e: Error) => void> = {};
    addBulk = vi.fn(async () => []);
    closeCalls = 0;
    async close() {
      this.closeCalls++;
    }
    constructor(
      public name: string,
      public options: unknown
    ) {
      made.queues.push(this as never);
    }
    on(event: string, handler: (e: Error) => void) {
      this.handlers[event] = handler;
      return this;
    }
  },
}));
vi.mock('@/lib/config/redis.config', () => ({
  getBullMQConnection: vi.fn(() => ({ tag: 'connection' })),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/app/lib/monitoring/logger';
import {
  addExternalJobs,
  externalQueue,
} from '@/app/lib/notifications/external-queue';

describe('the external-notify queue', () => {
  it('is not built by importing the module, and is built once on first use with the BullMQ connection', async () => {
    expect(made.queues).toHaveLength(0);
    await addExternalJobs(['ext-a'], undefined, 1000, { force: true });
    await addExternalJobs(['ext-b'], undefined, 1000, { force: true });
    expect(made.queues).toHaveLength(1);
    expect(made.queues[0]).toMatchObject({
      name: 'external-notify',
      options: { connection: { tag: 'connection' } },
    });
    expect(made.queues[0]!.addBulk).toHaveBeenCalledTimes(2);
  });

  it('logs a connection error once per distinct message, without more than the message', () => {
    void externalQueue.addBulk; // built
    const onError = made.queues[0]!.handlers['error']!;
    vi.mocked(logger.warn).mockClear();
    onError(new Error('ECONNREFUSED'));
    onError(new Error('ECONNREFUSED'));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    onError(new Error('ETIMEDOUT'));
    expect(logger.warn).toHaveBeenCalledTimes(2);
    onError(new Error('ECONNREFUSED'));
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('closing it closes the queue', async () => {
    await externalQueue.close();
    expect(made.queues[0]!.closeCalls).toBe(1);
  });
});

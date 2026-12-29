// @vitest-environment node
/**
 * ADR-0031 section 4: starting and stopping the `external-notify` worker. The queue manager and the queue are
 * replaced: what is checked is what the worker asks of them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  worker: { close: vi.fn(async () => undefined) },
  createWorker: vi.fn(),
  upsertJobScheduler: vi.fn(async () => undefined),
  queueClose: vi.fn(async () => undefined),
  sweep: vi.fn(),
}));

vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({ createWorker: h.createWorker }),
}));
vi.mock('@/app/lib/notifications/external-queue', () => ({
  externalQueue: {
    upsertJobScheduler: h.upsertJobScheduler,
    close: h.queueClose,
  },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: { tag: 'db' } }));
vi.mock('@/app/lib/notifications/external-delivery', () => ({
  deliverExternal: vi.fn(),
  sweepExternal: h.sweep,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/app/lib/monitoring/logger';
import {
  startExternalNotify,
  stopExternalNotify,
} from '@/app/workers/external-notify-worker';

beforeEach(async () => {
  await stopExternalNotify();
  h.createWorker.mockReset();
  h.createWorker.mockReturnValue(h.worker);
  h.upsertJobScheduler.mockClear();
  h.queueClose.mockClear();
  h.worker.close.mockClear();
  h.sweep.mockReset();
  h.sweep.mockResolvedValue({ expired: 0, queued: 0 });
});

describe('startExternalNotify', () => {
  it('creates one worker of 4 on the external-notify queue, even when started twice', async () => {
    await startExternalNotify();
    await startExternalNotify();
    expect(h.createWorker).toHaveBeenCalledTimes(1);
    const [name, processor, options] = h.createWorker.mock.calls[0]!;
    expect(name).toBe('external-notify');
    expect(typeof processor).toBe('function');
    expect(options).toEqual({ concurrency: 4 });
  });

  it('the processor it gives the worker runs a job (here, a sweep)', async () => {
    await startExternalNotify();
    h.sweep.mockClear();
    const processor = h.createWorker.mock.calls[0]![1] as (
      job: unknown
    ) => Promise<unknown>;
    await processor({
      name: 'sweep',
      data: {},
      attemptsMade: 0,
      opts: { attempts: 1 },
    });
    expect(h.sweep).toHaveBeenCalledTimes(1);
  });

  it('registers the sweep under a fixed scheduler id, every minute, with one attempt', async () => {
    await startExternalNotify();
    expect(h.upsertJobScheduler).toHaveBeenCalledTimes(1);
    const [id, repeat, template] = h.upsertJobScheduler.mock
      .calls[0]! as unknown as [
      string,
      { every: number },
      { name: string; opts: { attempts: number } },
    ];
    expect(id).toBe('external-notify-sweep');
    expect(repeat).toEqual({ every: 60_000 });
    expect(template).toMatchObject({ name: 'sweep', opts: { attempts: 1 } });
  });

  it('sweeps once at start', async () => {
    await startExternalNotify();
    expect(h.sweep).toHaveBeenCalledTimes(1);
  });

  it('still starts when the sweep at start fails, and says so without more than the message', async () => {
    h.sweep.mockRejectedValue(new Error('database not ready'));
    await expect(startExternalNotify()).resolves.toBeUndefined();
    expect(h.createWorker).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Startup sweep/),
      { metadata: { error: 'database not ready' } }
    );
  });
});

describe('stopExternalNotify', () => {
  it('closes the worker and the queue, and a second stop closes nothing more', async () => {
    await startExternalNotify();
    await stopExternalNotify();
    expect(h.worker.close).toHaveBeenCalledTimes(1);
    expect(h.queueClose).toHaveBeenCalledTimes(1);
    h.worker.close.mockClear();
    await stopExternalNotify();
    expect(h.worker.close).not.toHaveBeenCalled();
  });

  it('can start again after a stop', async () => {
    await startExternalNotify();
    await stopExternalNotify();
    await startExternalNotify();
    expect(h.createWorker).toHaveBeenCalledTimes(2);
  });

  it('a queue that fails to close does not fail the stop', async () => {
    await startExternalNotify();
    h.queueClose.mockRejectedValueOnce(new Error('closed'));
    await expect(stopExternalNotify()).resolves.toBeUndefined();
  });
});

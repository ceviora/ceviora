// @vitest-environment node
/**
 * ADR-0031 section 4: the sweep counts what the queue add says it added. A add that did nothing is not counted, and the
 * sweep stops there.
 */
import { describe, expect, it, vi } from 'vitest';

const add = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/notifications/external-queue', () => ({
  addExternalJobs: add,
  externalQueue: {},
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sweepExternal } from '@/app/lib/notifications/external-delivery';

const db = () => ({
  notificationLog: {
    updateMany: vi.fn(async () => ({ count: 0 })),
    findMany: vi.fn(async () =>
      ['ext-a', 'ext-b'].map(id => ({ id, createdAt: new Date(0) }))
    ),
    aggregate: vi.fn(async () => ({
      _count: { _all: 0 },
      _min: { createdAt: null },
    })),
  },
});

describe('sweepExternal and the result of the add', () => {
  it('does not count rows the add did not add, and stops', async () => {
    add.mockResolvedValueOnce(false);
    const database = db();
    const result = await sweepExternal(
      database as never,
      {} as never,
      new Date(),
      {}
    );
    expect(result.queued).toBe(0);
    expect(database.notificationLog.findMany).toHaveBeenCalledTimes(1);
  });

  it('counts the rows of an add that worked, and always asks with force', async () => {
    add.mockResolvedValue(true);
    const result = await sweepExternal(
      db() as never,
      {} as never,
      new Date(),
      {}
    );
    expect(result.queued).toBe(2);
    expect(add.mock.calls[0]![3]).toEqual({ force: true });
  });
});

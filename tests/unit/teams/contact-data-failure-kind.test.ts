// @vitest-environment node
/** The log of a failed retention statement says when it was a timeout (the Prisma code is P2010 for all). */
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ deleteInBatches: vi.fn() }));
vi.mock('@/app/lib/db/delete-in-batches', () => ({
  deleteInBatches: mocks.deleteInBatches,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  failureKind,
  pruneContactData,
} from '@/app/lib/teams/contact-data-retention';
import { logger } from '@/app/lib/monitoring/logger';

const sqlStateError = (state: string) =>
  Object.assign(new Error('driver error'), {
    code: 'P2010',
    meta: { driverAdapterError: { cause: { code: state } } },
  });

afterEach(() => vi.clearAllMocks());

describe('failureKind', () => {
  it.each([
    ['statement_timeout', sqlStateError('57014')],
    ['lock_timeout', sqlStateError('55P03')],
    ['other', sqlStateError('23505')],
    ['other', new Error('boom')],
    ['other', null],
  ])('is %s', (kind, error) => {
    expect(failureKind(error)).toBe(kind);
  });
});

describe('the log of a failed table', () => {
  it.each([
    ['57014', 'statement_timeout'],
    ['55P03', 'lock_timeout'],
  ])(
    'SQLSTATE %s is logged as kind %s, with the table and the Prisma code',
    async (state, kind) => {
      mocks.deleteInBatches
        .mockRejectedValueOnce(sqlStateError(state))
        .mockResolvedValueOnce({ deleted: 0, truncated: false });
      await expect(pruneContactData({} as never)).rejects.toThrow();
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
        metadata: { table: 'notification_logs', kind, code: 'P2010' },
      });
    }
  );

  it('any other failure has no kind key (absence means other)', async () => {
    mocks.deleteInBatches
      .mockRejectedValueOnce(sqlStateError('23505'))
      .mockResolvedValueOnce({ deleted: 0, truncated: false });
    await expect(pruneContactData({} as never)).rejects.toThrow();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
      metadata: { table: 'notification_logs', code: 'P2010' },
    });
  });
});

// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withAdvisoryLock } from '@/app/lib/database/advisory-lock';
import type { PrismaClient } from '@/lib/generated/prisma/client';

/** A client whose lock query succeeds and whose keepalive `SELECT 1` fails, as when the lock's connection drops. */
function droppingClient() {
  let calls = 0;
  const tx = {
    $queryRaw: vi.fn(async () => {
      calls += 1;
      if (calls === 1) return [{ ok: true }];
      throw new Error('connection terminated');
    }),
  };
  return {
    tx,
    db: {
      $transaction: (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
    } as unknown as PrismaClient,
  };
}

describe('withAdvisoryLock', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    unhandled.length = 0;
  });

  it('does not leave an unhandled rejection when the keepalive fails while the job runs', async () => {
    process.on('unhandledRejection', onUnhandled);
    const { db, tx } = droppingClient();
    const result = await withAdvisoryLock(
      db,
      1,
      async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return 'done';
      },
      { keepAliveMs: 5 }
    );
    await new Promise(resolve => setImmediate(resolve));
    expect(result).toEqual({ ran: true, value: 'done' });
    expect(unhandled).toEqual([]);
    // The keepalive stopped after the failure instead of retrying on a dead connection.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('reports ran: false when another run holds the lock', async () => {
    const db = {
      $transaction: (cb: (t: unknown) => Promise<unknown>) =>
        cb({ $queryRaw: async () => [{ ok: false }] }),
    } as unknown as PrismaClient;
    const fn = vi.fn();
    expect(await withAdvisoryLock(db, 1, fn)).toEqual({ ran: false });
    expect(fn).not.toHaveBeenCalled();
  });
});

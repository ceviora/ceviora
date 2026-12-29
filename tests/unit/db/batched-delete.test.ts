/**
 * Batched deletes: a backlog is removed in chunks of 1000-5000 IDs, so a first run / a run after an outage does not
 * hit statement_timeout on one huge DELETE and fail the same way every time.
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';
import {
  DELETE_BATCH_SIZE,
  MAX_DELETE_BATCH_SIZE,
  MIN_DELETE_BATCH_SIZE,
  deleteIdsInBatches,
  deleteWhereInBatches,
} from '@/app/lib/db/batched-delete';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

describe('deleteIdsInBatches', () => {
  it('splits into chunks of the default size and sums the counts', async () => {
    const sizes: number[] = [];
    const total = await deleteIdsInBatches(ids(2 * DELETE_BATCH_SIZE + 5), async (b) => {
      sizes.push(b.length);
      return { count: b.length };
    });
    expect(sizes).toEqual([DELETE_BATCH_SIZE, DELETE_BATCH_SIZE, 5]);
    expect(total).toBe(2 * DELETE_BATCH_SIZE + 5);
  });

  it('does nothing for an empty list', async () => {
    const del = vi.fn();
    expect(await deleteIdsInBatches([], del)).toBe(0);
    expect(del).not.toHaveBeenCalled();
  });

  it.each([
    [1, MIN_DELETE_BATCH_SIZE],
    [999_999, MAX_DELETE_BATCH_SIZE],
    [Number.NaN, DELETE_BATCH_SIZE],
  ])('clamps batchSize %d to %d', async (requested, effective) => {
    const sizes: number[] = [];
    await deleteIdsInBatches(ids(MAX_DELETE_BATCH_SIZE + 1), async (b) => {
      sizes.push(b.length);
      return { count: b.length };
    }, requested);
    expect(sizes[0]).toBe(effective);
  });

  it('keeps earlier chunks when a later one fails (rethrows)', async () => {
    let done = 0;
    await expect(
      deleteIdsInBatches(ids(3 * MIN_DELETE_BATCH_SIZE), async (b) => {
        if (done === 2) throw new Error('57014');
        done += 1;
        return { count: b.length };
      }, MIN_DELETE_BATCH_SIZE)
    ).rejects.toThrow('57014');
    expect(done).toBe(2);
  });
});

describe('deleteWhereInBatches', () => {
  it('repeats select + delete until a chunk is not full', async () => {
    let remaining = 2 * MIN_DELETE_BATCH_SIZE + 10;
    const takes: number[] = [];
    const total = await deleteWhereInBatches(
      async (take) => {
        takes.push(take);
        return ids(Math.min(take, remaining));
      },
      async (b) => {
        remaining -= b.length;
        return { count: b.length };
      },
      MIN_DELETE_BATCH_SIZE
    );
    expect(total).toBe(2 * MIN_DELETE_BATCH_SIZE + 10);
    expect(takes).toEqual([MIN_DELETE_BATCH_SIZE, MIN_DELETE_BATCH_SIZE, MIN_DELETE_BATCH_SIZE]);
    expect(remaining).toBe(0);
  });

  it('stops when nothing matches', async () => {
    const del = vi.fn();
    expect(await deleteWhereInBatches(async () => [], del)).toBe(0);
    expect(del).not.toHaveBeenCalled();
  });

  it('does not spin when a chunk deletes nothing', async () => {
    const select = vi.fn(async (take: number) => ids(take));
    const total = await deleteWhereInBatches(select, async () => ({ count: 0 }), MIN_DELETE_BATCH_SIZE);
    expect(total).toBe(0);
    expect(select).toHaveBeenCalledTimes(1);
  });
});

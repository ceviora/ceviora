// @vitest-environment node
/** One OSV source for the life of the worker: a new one for each run would forget the last index and download it again. */
import { expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn(() => ({ kept: true })));
const run = vi.hoisted(() => vi.fn(async (_options: unknown) => ({})));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/app/lib/supply-chain/osv-source', () => ({
  createOsvSource: create,
}));
vi.mock('@/app/lib/supply-chain/osv-sync', () => ({ runOsvSync: run }));
vi.mock('@/app/lib/supply-chain/rematch-queue', () => ({
  enqueueRematch: vi.fn(async () => {}),
}));

it('is made once and given to every run', async () => {
  const { processOsvSyncJob } = await import('@/app/workers/osv-sync-worker');
  await processOsvSyncJob('npm');
  await processOsvSyncJob('npm');
  expect(create).toHaveBeenCalledTimes(1);
  const sources = run.mock.calls.map(
    ([o]) => (o as { source: unknown }).source
  );
  expect(sources[0]).toBe(sources[1]);
  expect(sources[0]).toEqual({ kept: true });
});

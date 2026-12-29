// @vitest-environment node
/**
 * The sync queue gauges are derived from the database at scrape time (the sync runs in the worker, which is not
 * scraped): the query is stubbed here; tests/integration/supply-chain/github-app-sync.db.test.ts runs it on PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  githubRepositoriesByStatus,
  githubSyncOldestMarkAge,
  githubSyncPending,
  refreshGithubAppSyncMetrics,
} from '@/app/lib/supply-chain/metrics';

const NOW = new Date('2026-11-15T12:00:00Z');
const value = async (g: typeof githubSyncPending) =>
  (await g.get()).values[0]?.value;
// The refresh makes two queries: the queue (count, oldest mark) and the count by sync status
const db = (rows: unknown, byStatus: unknown = []) =>
  ({
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce(byStatus),
  }) as never;

describe('refreshGithubAppSyncMetrics', () => {
  beforeEach(() => {
    githubSyncPending.reset();
    githubSyncOldestMarkAge.reset();
    githubRepositoriesByStatus.reset();
  });

  it('counts repositories by sync status: every status of the closed set has a series, none other', async () => {
    await refreshGithubAppSyncMetrics(
      db(
        [{ n: 0n, oldest: null }],
        [
          { status: 'ok', n: 5n },
          { status: 'error', n: 2n },
          { status: 'something-else', n: 9n },
        ]
      ),
      NOW
    );
    const values = (await githubRepositoriesByStatus.get()).values;
    const byLabel = Object.fromEntries(
      values.map(v => [v.labels['sync_status'], v.value])
    );
    expect(byLabel).toEqual({
      pending: 0,
      ok: 5,
      'no-lockfile': 0,
      'unsupported-lockfile': 0,
      'too-large': 0,
      'not-found': 0,
      forbidden: 0,
      error: 2,
    });
  });

  it('sets the count and the age of the oldest mark', async () => {
    await refreshGithubAppSyncMetrics(
      db([{ n: 4n, oldest: new Date('2026-11-15T11:50:00Z') }]),
      NOW
    );
    expect(await value(githubSyncPending)).toBe(4);
    expect(await value(githubSyncOldestMarkAge)).toBe(600);
  });

  it('is 0 / 0 when nothing waits', async () => {
    await refreshGithubAppSyncMetrics(db([{ n: 0n, oldest: null }]), NOW);
    expect(await value(githubSyncPending)).toBe(0);
    expect(await value(githubSyncOldestMarkAge)).toBe(0);
    await refreshGithubAppSyncMetrics(db([]), NOW);
    expect(await value(githubSyncPending)).toBe(0);
  });

  it('never reports a negative age (a mark newer than now)', async () => {
    await refreshGithubAppSyncMetrics(
      db([{ n: 1n, oldest: new Date('2026-11-15T12:00:05Z') }]),
      NOW
    );
    expect(await value(githubSyncOldestMarkAge)).toBe(0);
  });

  it('a failed query throws and leaves the gauges as they were', async () => {
    githubSyncPending.set(7);
    const failing = {
      $queryRaw: vi.fn().mockRejectedValue(new Error('down')),
    } as never;
    await expect(refreshGithubAppSyncMetrics(failing, NOW)).rejects.toThrow(
      'down'
    );
    expect(await value(githubSyncPending)).toBe(7);
  });
});

/**
 * The news-feed gauges are counted from the database when /api/metrics is scraped (the crawler is in the worker,
 * which is not scraped). Here the database is a stub that records the query; tests/integration/news/
 * news-feed-metrics.db.test.ts runs the same counts against PostgreSQL.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  NEWS_FEED_STALE_MS,
  refreshNewsFeedMetrics,
} from '@/app/lib/news/feed-metrics';
import {
  metricsRegistry,
  newsFeedsConfigured,
  newsFeedsStale,
  newsRssLastCompleted,
} from '@/app/lib/monitoring/metrics';

const NOW = new Date('2026-11-14T12:00:00.000Z');
const value = async (gauge: typeof newsFeedsStale) =>
  (await gauge.get()).values[0]?.value;
const stubDb = (
  count: ReturnType<typeof vi.fn>,
  jobs: Array<{ completedAt: Date; payload: unknown }> = []
) =>
  ({
    securityNewsSource: { count },
    jobQueue: { findMany: vi.fn().mockResolvedValue(jobs) },
  }) as never;

describe('refreshNewsFeedMetrics', () => {
  beforeEach(() => {
    newsFeedsConfigured.reset();
    newsFeedsStale.reset();
    newsRssLastCompleted.reset();
  });

  it('sets both gauges from the two counts', async () => {
    const count = vi
      .fn()
      .mockImplementation(async ({ where }: { where: { OR?: unknown } }) =>
        where.OR ? 1 : 4
      );
    await refreshNewsFeedMetrics(stubDb(count), NOW);
    expect(await value(newsFeedsConfigured)).toBe(4);
    expect(await value(newsFeedsStale)).toBe(1);
    expect(await metricsRegistry.metrics()).toMatch(
      /^ceviora_news_feeds_stale(\{[^}]*\})? 1$/m
    );
  });

  it('counts registered, active RSS rows, stale at 24 hours (a null lastSuccessAt counts from registeredAt)', async () => {
    const count = vi.fn().mockResolvedValue(0);
    await refreshNewsFeedMetrics(stubDb(count), NOW);
    const cutoff = new Date(NOW.getTime() - NEWS_FEED_STALE_MS);
    expect(NEWS_FEED_STALE_MS).toBe(24 * 3_600_000);
    const eligible = {
      registeredAt: { not: null },
      isActive: true,
      type: 'RSS',
    };
    expect(count).toHaveBeenCalledWith({ where: eligible });
    expect(count).toHaveBeenCalledWith({
      where: {
        ...eligible,
        OR: [
          { lastSuccessAt: { lte: cutoff } },
          { lastSuccessAt: null, registeredAt: { lte: cutoff } },
        ],
      },
    });
  });

  it('a failed count throws and leaves both gauges as they were', async () => {
    newsFeedsConfigured.set(3);
    newsFeedsStale.set(2);
    const count = vi
      .fn()
      .mockImplementation(async ({ where }: { where: { OR?: unknown } }) => {
        if (where.OR) throw new Error('db down');
        return 9;
      });
    await expect(refreshNewsFeedMetrics(stubDb(count), NOW)).rejects.toThrow(
      'db down'
    );
    expect(await value(newsFeedsConfigured)).toBe(3);
    expect(await value(newsFeedsStale)).toBe(2);
  });

  it('the stale count has no url condition', async () => {
    const count = vi.fn().mockResolvedValue(0);
    await refreshNewsFeedMetrics(stubDb(count), NOW);
    for (const [arg] of count.mock.calls)
      expect(arg.where).not.toHaveProperty('url');
  });

  it('takes the last scheduled fetch_rss completion, not the job for one feed, and is 0 when there is none', async () => {
    const count = vi.fn().mockResolvedValue(0);
    const t = (iso: string) => new Date(iso);
    await refreshNewsFeedMetrics(
      stubDb(count, [
        { completedAt: t('2026-11-14T11:59:00Z'), payload: { feedId: 'x' } },
        { completedAt: t('2026-11-14T11:30:00Z'), payload: {} },
        { completedAt: t('2026-11-14T11:00:00Z'), payload: null },
      ]),
      NOW
    );
    expect(await value(newsRssLastCompleted)).toBe(
      t('2026-11-14T11:30:00Z').getTime() / 1000
    );
    await refreshNewsFeedMetrics(stubDb(count, []), NOW);
    expect(await value(newsRssLastCompleted)).toBe(0);
  });
});

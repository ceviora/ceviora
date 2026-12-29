/**
 * The news-feed gauges, set from the database when /api/metrics is scraped. The crawler runs in the worker process,
 * which is not scraped, so a gauge set inside the RSS job would never reach Prometheus.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  newsFeedsConfigured,
  newsFeedsStale,
  newsRssLastCompleted,
} from '@/app/lib/monitoring/metrics';
import { isSingleFeedPayload } from './feeds';

/** A feed whose last success is older than this (or that never succeeded since it was registered) is stale. */
export const NEWS_FEED_STALE_MS = 24 * 60 * 60 * 1000;
/** The feeds that the crawler reads: registered, active RSS rows. */
const ELIGIBLE = {
  registeredAt: { not: null },
  isActive: true,
  type: 'RSS',
} as const;

/**
 * The eligible feeds that were read within the 24 hours before `now`, or registered within them. A read counts although
 * some items failed, when others are stored (new ones or old ones): one bad item does not make the feed unread (the gauge still calls it stale, for the
 * operator).
 */
export function readNewsFeeds(now: Date) {
  const cutoff = new Date(now.getTime() - NEWS_FEED_STALE_MS);
  return {
    ...ELIGIBLE,
    OR: [
      { lastSuccessAt: { gt: cutoff } },
      {
        lastFetchError: 'partial',
        lastFetchedAt: { gt: cutoff },
        lastItemCount: { gt: 0 },
      },
      { lastSuccessAt: null, registeredAt: { gt: cutoff } },
    ],
  };
}

/** How many of the latest completed fetch_rss jobs are read to find the last scheduled one (the others are for one feed). */
const RECENT_JOBS = 50;

/**
 * Sets, from the database:
 * - ceviora_news_feeds_configured: registered, active RSS rows.
 * - ceviora_news_feeds_stale: of those, the ones whose lastSuccessAt is 24 hours old or more (a null lastSuccessAt
 *   counts from registeredAt).
 * - ceviora_news_rss_last_completed_timestamp_seconds: completedAt of the last completed scheduled `fetch_rss` job
 *   (the job for one feed carries a feedId and is not counted); 0 when none is recorded.
 * A query that fails throws before any gauge is set, so they all keep their last value (the caller logs and goes on).
 */
export async function refreshNewsFeedMetrics(
  db: Pick<PrismaClient, 'securityNewsSource' | 'jobQueue'>,
  now: Date = new Date()
): Promise<void> {
  const cutoff = new Date(now.getTime() - NEWS_FEED_STALE_MS);
  const [configured, stale, jobs] = await Promise.all([
    db.securityNewsSource.count({ where: ELIGIBLE }),
    db.securityNewsSource.count({
      where: {
        ...ELIGIBLE,
        OR: [
          { lastSuccessAt: { lte: cutoff } },
          { lastSuccessAt: null, registeredAt: { lte: cutoff } },
        ],
      },
    }),
    db.jobQueue.findMany({
      where: {
        name: 'fetch_rss',
        status: 'COMPLETED',
        completedAt: { not: null },
      },
      select: { completedAt: true, payload: true },
      orderBy: { completedAt: 'desc' },
      take: RECENT_JOBS,
    }),
  ]);
  newsFeedsConfigured.set(configured);
  newsFeedsStale.set(stale);
  const last = jobs.find(job => !isSingleFeedPayload(job.payload))?.completedAt;
  // 0 when none is recorded (a gauge without labels cannot drop its series): time() - 0 is over the alert's limit
  newsRssLastCompleted.set(last ? Math.floor(last.getTime() / 1000) : 0);
}

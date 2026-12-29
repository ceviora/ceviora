/**
 * The fetch that follows a registration: a job for that one feed, run by the worker (the API never fetches). A queue
 * that cannot be reached is logged and ignored: the registration has already committed, and the regular tick fetches
 * the feed anyway.
 */
import { logger } from '@/app/lib/monitoring/logger';
import { withTimeout } from './with-timeout';

export const ENQUEUE_TIMEOUT_MS = 3000;

export async function enqueueFeedFetch(feedId: string): Promise<boolean> {
  try {
    // loaded here, not at import: importing a route must not touch Redis
    const [
      { getQueueManager },
      { QUEUE_NAMES, JOB_NAMES, DEFAULT_JOB_OPTIONS },
    ] = await Promise.all([
      import('@/app/api/_lib/queue/manager'),
      import('@/app/api/_lib/queue/config'),
    ]);
    const queue = getQueueManager().getQueue(QUEUE_NAMES.CRAWLER);
    await withTimeout(
      queue.add(
        JOB_NAMES.FETCH_RSS,
        { feedId, timestamp: new Date().toISOString() },
        // one first fetch per feed at a time (BullMQ refuses ':' in a custom id)
        { ...DEFAULT_JOB_OPTIONS, jobId: `news-feed-first-${feedId}` }
      ),
      ENQUEUE_TIMEOUT_MS,
      () => new Error('enqueue timeout')
    );
    return true;
  } catch (error) {
    logger.warn('[news-feeds] could not enqueue the first fetch', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * PR-H1 TDA-1: there is no dead-letter queue, so the crawler and analytics queues keep a failed job for 7 days and
 * then remove it. With `removeOnFail: false` a feed whose first fetch failed could never queue the same jobId again
 * (`news-feed-first-<id>`), and failed jobs would pile up in Redis forever.
 */
import { describe, it, expect } from 'vitest';
import { DEFAULT_JOB_OPTIONS } from '@/app/api/_lib/queue/config';
import { scheduledJobOptions } from '@/app/api/_lib/scheduler/crawler-scheduler';

const SEVEN_DAYS = { age: 7 * 24 * 3600 };

describe('failed jobs are kept for 7 days, then removed', () => {
  it('the default job options', () => {
    expect(DEFAULT_JOB_OPTIONS.removeOnFail).toEqual(SEVEN_DAYS);
  });

  it('the scheduled RSS job and the scheduled cleanup job', () => {
    expect(scheduledJobOptions('rss-sync').removeOnFail).toEqual(SEVEN_DAYS);
    expect(scheduledJobOptions('cleanup').removeOnFail).toEqual(SEVEN_DAYS);
  });
});

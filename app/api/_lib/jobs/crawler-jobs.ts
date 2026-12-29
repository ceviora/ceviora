/**
 * Crawler Job Processors
 * The news path only: fetch the RSS feeds into security_news (the source of the "suspected" vendor incidents,
 * ADR-0024) and clean up old rows. The CVE feeds (NVD, GitHub advisories, npm audit, CISA KEV) were removed with the
 * legacy CVE monitoring feature (2026-11-13).
 */

import { Job, UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { prisma } from '@/app/lib/prisma';
import { batchPrisma } from '@/app/lib/prisma-batch';
import {
  MIN_DELETE_BATCH_SIZE,
  deleteWhereInBatches,
} from '@/app/lib/db/batched-delete';
import { JobStatus } from '@/lib/generated/prisma/browser';
import { logger } from '@/app/api/_lib/logger';
import { purgeSuspectedIncidents } from './news-retention';
import { SUSPECTED_INCIDENT_RETENTION_DAYS } from '@/app/lib/vendors/retention';
import { FeedIdSchema } from '@/app/lib/news/api-schemas';
import { loadRegisteredFeed, loadRegisteredFeeds } from '@/app/lib/news/feeds';
import type { RSSFeedConfig } from '@/app/lib/news/feed-config';

export { SUSPECTED_INCIDENT_RETENTION_DAYS };

/**
 * The feeds one RSS job fetches.
 * - `feedId` in the payload (the job after a registration): that feed, when it is registered, active and RSS.
 * - otherwise: the registered, active RSS rows. None means nothing is fetched (a warning and the gauge); there is no
 *   built-in list to fall back to. A database error propagates and fails the job.
 */
async function resolveFeeds(data: unknown): Promise<RSSFeedConfig[]> {
  const rawId =
    typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)['feedId']
      : undefined;
  if (rawId !== undefined) {
    const id = FeedIdSchema.safeParse(rawId);
    const feed = id.success ? await loadRegisteredFeed(prisma, id.data) : null;
    if (!feed)
      logger.warn(
        '[RSSCrawler] the feed of this job is not registered and active; nothing to fetch'
      );
    return feed ? [feed] : [];
  }
  const feeds = await loadRegisteredFeeds(prisma);
  if (feeds.length === 0)
    logger.warn(
      '[RSSCrawler] no feed is registered and active; nothing to fetch'
    );
  return feeds;
}

/**
 * Process RSS feed fetch job
 */
export async function processRSSFetchJob(job: Job) {
  logger.debug(`Processing RSS fetch job ${job.id}`);
  const startTime = Date.now();

  // Import RSS crawler
  const { rssCrawler } = await import('@/app/lib/news/rss-crawler');

  // Create job record in database
  const jobRecord = await prisma.jobQueue.create({
    data: {
      name: 'fetch_rss',
      status: JobStatus.RUNNING,
      startedAt: new Date(),
      payload: job.data,
    },
  });

  try {
    // Run the RSS crawler over the feeds this job is for (see resolveFeeds); the payload carries no URL
    const feeds = await resolveFeeds(job.data);
    const result = await rssCrawler.syncAll(feeds);

    // Update job record with success
    await prisma.jobQueue.update({
      where: { id: jobRecord.id },
      data: {
        status: JobStatus.COMPLETED,
        completedAt: new Date(),
        result: result as any,
      },
    });

    const duration = Date.now() - startTime;
    logger.debug(
      `RSS fetch completed in ${duration}ms. Processed: ${result.processed}, Errors: ${result.errors}`
    );

    // Record metrics
    await prisma.systemMetrics.create({
      data: {
        metric: 'rss_fetch_duration',
        value: duration,
        labels: {
          processed: result.processed,
          errors: result.errors,
          feeds: result.feeds.length,
        },
      },
    });

    return result;
  } catch (error) {
    // Update job record with failure
    await prisma.jobQueue.update({
      where: { id: jobRecord.id },
      data: {
        status: JobStatus.FAILED,
        failedAt: new Date(),
        error: error instanceof Error ? error.message : String(error),
      },
    });

    throw error;
  }
}

/**
 * The data of a cleanup job: `daysToKeep` is a whole number of days from 0 to 3650 (default 90). 0 is a real value
 * (keep nothing: every finished row older than now is removed; a row that is still unfinished is kept for a day, see
 * UNFINISHED_JOB_MIN_AGE_MS). Anything else (a negative or fractional number, a string, NaN, null) fails the job
 * before it removes a row, without a retry (it would fail the same way): a negative value would be a cutoff in the
 * future that removes everything, and a non-number an Invalid Date that only fails one stage.
 */
export const CleanupJobDataSchema = z.object({
  daysToKeep: z.number().int().min(0).max(3650).default(90),
});

/** A job_queue row that is still unfinished is not removed before it is this old, whatever `daysToKeep` is. */
export const UNFINISHED_JOB_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Clean up old data. `now` is injected (default: the current time) so the cutoffs are deterministic.
 */
export async function processCleanupJob(job: Job, now: Date = new Date()) {
  logger.debug(`Processing cleanup job ${job.id}`);
  const parsed = CleanupJobDataSchema.safeParse(job.data ?? {});
  if (!parsed.success) {
    logger.error(
      `Cleanup job ${job.id} has invalid data; nothing was removed`,
      {
        issues: parsed.error.issues.map(i => i.message),
      }
    );
    throw new UnrecoverableError('Invalid cleanup job data');
  }
  const { daysToKeep } = parsed.data;

  const cutoffDate = new Date(now);
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  // Clean old data in chunks of IDs on the batch client (a single DELETE over a backlog can exceed
  // statement_timeout and then fail the same way on every run). The ORDER BY id keeps each run deterministic.
  const deleteOld = async (
    selectIds: (take: number) => Promise<{ id: string }[]>,
    deleteByIds: (ids: string[]) => Promise<{ count: number }>,
    batchSize?: number
  ): Promise<number> =>
    deleteWhereInBatches(
      async take => (await selectIds(take)).map(r => r.id),
      deleteByIds,
      batchSize
    );

  // Each stage is independent: one that throws is logged and the next still runs, so a failing table cannot keep
  // another from being enforced. The job fails at the end.
  const failed: string[] = [];
  const stage = async (name: string, work: () => Promise<number>) => {
    try {
      return await work();
    } catch (error) {
      failed.push(name);
      logger.error(`Cleanup of ${name} failed`, {
        stage: name,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  };

  const deletedNews = await stage('security_news', () =>
    deleteOld(
      take =>
        batchPrisma.securityNews.findMany({
          where: { createdAt: { lt: cutoffDate } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take,
        }),
      ids =>
        batchPrisma.securityNews.deleteMany({ where: { id: { in: ids } } }),
      // Smallest chunk: each news row cascades to alerts (no index on newsId)
      MIN_DELETE_BATCH_SIZE
    )
  );

  // Suspected vendor incidents (a third party's news title and link): 365 days from creation, whatever daysToKeep is
  // (news-retention.ts)
  const deletedSuspectedIncidents = await stage('vendor_incidents', () =>
    purgeSuspectedIncidents(deleteOld)
  );

  // Finished rows first. Then the rows a worker left RUNNING / PENDING / CANCELLED (it died between the create and the
  // update of the row; the job itself is gone from the queue): the same retention, but never younger than a day, so
  // that a daysToKeep of 0 (validated above) cannot remove a job that is running now.
  const unfinishedCutoff = new Date(
    Math.min(cutoffDate.getTime(), now.getTime() - UNFINISHED_JOB_MIN_AGE_MS)
  );
  const deleteJobs = (statuses: JobStatus[], cutoff: Date) =>
    deleteOld(
      take =>
        batchPrisma.jobQueue.findMany({
          where: { createdAt: { lt: cutoff }, status: { in: statuses } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take,
        }),
      ids => batchPrisma.jobQueue.deleteMany({ where: { id: { in: ids } } })
    );
  const deletedJobs = await stage(
    'job_queue',
    async () =>
      (await deleteJobs([JobStatus.COMPLETED, JobStatus.FAILED], cutoffDate)) +
      (await deleteJobs(
        [JobStatus.RUNNING, JobStatus.PENDING, JobStatus.CANCELLED],
        unfinishedCutoff
      ))
  );

  const deletedMetrics = await stage('system_metrics', () =>
    deleteOld(
      take =>
        batchPrisma.systemMetrics.findMany({
          where: { timestamp: { lt: cutoffDate } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take,
        }),
      ids =>
        batchPrisma.systemMetrics.deleteMany({ where: { id: { in: ids } } })
    )
  );

  if (failed.length > 0) {
    const error = new Error(`Cleanup failed for: ${failed.join(', ')}`);
    logger.error('Cleanup job failed:', error);
    throw error;
  }

  logger.debug(
    `Cleanup completed. Deleted: ${deletedNews} news, ${deletedJobs} jobs, ${deletedMetrics} metrics`
  );

  return {
    deletedNews,
    deletedJobs,
    deletedMetrics,
    deletedSuspectedIncidents,
  };
}

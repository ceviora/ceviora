/**
 * Crawler Worker
 * Initializes and runs the crawler job workers
 */

import { getQueueManager } from '../queue/manager';
import { QUEUE_NAMES, JOB_NAMES } from '../queue/config';
import { logger } from '@/app/api/_lib/logger';
import { processRSSFetchJob, processCleanupJob } from '../jobs/crawler-jobs';
import {
  crawlerExecutions,
  itemsCrawled,
  crawlerDuration,
  crawlerErrorsTotal,
} from '@/app/lib/monitoring/metrics';

export class CrawlerWorker {
  private running = false;

  /**
   * Start the crawler worker
   */
  async start() {
    if (this.running) {
      logger.debug('Crawler worker is already running');
      return;
    }

    logger.debug('Starting crawler worker...');
    const queueManager = getQueueManager();

    // Create crawler queue worker
    const crawlerWorker = queueManager.createWorker(
      QUEUE_NAMES.CRAWLER,
      async job => {
        const startTime = Date.now();
        const correlationId = `crawler-${job.id}-${Date.now()}`;
        const source = this.getJobSource(job.name);

        logger.debug(`Processing job ${job.name} (${job.id})`, {
          correlationId,
        });
        logger.info('Starting crawler job', {
          operation: 'processCrawlerJob',
          correlationId,
          metadata: { jobId: job.id, jobName: job.name, source },
        });

        // Increment execution counter if metrics enabled
        if (
          process.env['CRAWLER_METRICS_ENABLED'] === 'true' ||
          process.env['ENABLE_METRICS'] === 'true'
        ) {
          crawlerExecutions.inc({ source, status: 'started' });
        }

        try {
          let result: any;
          let itemCount = 0;

          switch (job.name) {
            case JOB_NAMES.FETCH_RSS:
              result = await processRSSFetchJob(job);
              break;
            default:
              throw new Error(`Unknown job type: ${job.name}`);
          }

          // Extract item count from result if available
          if (result && typeof result === 'object') {
            itemCount =
              result.itemsProcessed || result.count || result.processed || 0;
          }

          // Record success metrics
          const duration = (Date.now() - startTime) / 1000;
          if (
            process.env['CRAWLER_METRICS_ENABLED'] === 'true' ||
            process.env['ENABLE_METRICS'] === 'true'
          ) {
            crawlerExecutions.inc({ source, status: 'completed' });
            if (itemCount > 0) {
              itemsCrawled.inc({ source, status: 'success' }, itemCount);
            }
            crawlerDuration.observe({ source }, duration);
          }

          logger.info('Crawler job completed successfully', {
            operation: 'processCrawlerJob',
            correlationId,
            duration,
            metadata: { jobId: job.id, jobName: job.name, source, itemCount },
          });

          return result;
        } catch (error) {
          // Record error metrics
          const duration = (Date.now() - startTime) / 1000;
          if (
            process.env['CRAWLER_METRICS_ENABLED'] === 'true' ||
            process.env['ENABLE_METRICS'] === 'true'
          ) {
            crawlerExecutions.inc({ source, status: 'failed' });
            crawlerErrorsTotal.inc({
              source,
              error_type: (error as Error).name || 'UnknownError',
            });
            crawlerDuration.observe({ source }, duration);
          }

          logger.error('Crawler job failed', error as Error, {
            operation: 'processCrawlerJob',
            correlationId,
            duration,
            metadata: { jobId: job.id, jobName: job.name, source },
          });

          throw error;
        }
      },
      {
        concurrency: 2,
        limiter: {
          max: 10,
          duration: 60000, // 10 jobs per minute
        },
      }
    );

    // Create analytics queue worker
    const analyticsWorker = queueManager.createWorker(
      QUEUE_NAMES.ANALYTICS,
      async job => {
        logger.debug(`Processing analytics job ${job.name} (${job.id})`);

        switch (job.name) {
          case JOB_NAMES.CLEANUP_OLD_DATA:
            return await processCleanupJob(job);
          default:
            throw new Error(`Unknown job type: ${job.name}`);
        }
      },
      {
        concurrency: 1,
      }
    );

    // Set up error handlers
    crawlerWorker.on('failed', (job, err) => {
      logger.error(`Job ${job?.name} (${job?.id}) failed:`, err);
    });

    crawlerWorker.on('completed', job => {
      logger.debug(`Job ${job.name} (${job.id}) completed successfully`);
    });

    analyticsWorker.on('failed', (job, err) => {
      logger.error(`Analytics job ${job?.name} (${job?.id}) failed:`, err);
    });

    analyticsWorker.on('completed', job => {
      logger.debug(
        `Analytics job ${job.name} (${job.id}) completed successfully`
      );
    });

    this.running = true;
    logger.debug('Crawler worker started successfully');
  }

  /**
   * Stop the crawler worker
   */
  async stop() {
    if (!this.running) {
      logger.debug('Crawler worker is not running');
      return;
    }

    logger.debug('Stopping crawler worker...');
    const queueManager = getQueueManager();
    await queueManager.shutdown();

    this.running = false;
    logger.debug('Crawler worker stopped');
  }

  /**
   * Get worker status
   */
  getStatus() {
    return {
      isRunning: this.running,
    };
  }

  /**
   * Check if worker is running
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Get job source from job name for metrics labeling
   */
  private getJobSource(jobName: string): string {
    switch (jobName) {
      case JOB_NAMES.FETCH_RSS:
        return 'rss';
      case JOB_NAMES.CLEANUP_OLD_DATA:
        return 'cleanup';
      default:
        return 'unknown';
    }
  }
}

// Export singleton instance
export const crawlerWorker = new CrawlerWorker();

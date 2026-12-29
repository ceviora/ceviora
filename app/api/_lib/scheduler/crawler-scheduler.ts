/**
 * Crawler Scheduler
 * Schedules the news path only: the RSS feed sync and the cleanup of old rows (node-cron)
 */

import * as cron from 'node-cron';
import { getQueueManager } from '../queue/manager';
import {
  QUEUE_NAMES,
  JOB_NAMES,
  CRON_SCHEDULES,
  DEFAULT_JOB_OPTIONS,
  DEFAULT_RSS_CRON,
} from '../queue/config';
import { logger } from '../../../lib/monitoring/logger';

/**
 * Several processes can run this scheduler at once (server.ts and worker.ts, or a scaled-out server). Every one of
 * them fires the same cron tick, so each enqueue carries a deduplication id: BullMQ ignores an add whose id is still
 * within the TTL, which leaves one job per tick. The TTL is far shorter than the shortest cron interval (5 minutes)
 * and longer than any realistic clock skew between processes. Manual triggers (`triggerJob`) are not deduplicated.
 */
export const SCHEDULE_DEDUP_TTL_MS = 30_000;

export function scheduledJobOptions(id: string) {
  return {
    ...DEFAULT_JOB_OPTIONS,
    deduplication: { id: `cron:${id}`, ttl: SCHEDULE_DEDUP_TTL_MS },
  };
}

/**
 * ENABLE_SCHEDULER=false keeps a process from starting the cron scheduler (for example the server when a separate
 * worker container owns scheduling). Only `true` / `false` are accepted; unset or any other value (with a warning) means enabled. Deduplication above keeps the jobs
 * from doubling even when several processes leave it enabled.
 */
export function isSchedulerEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return readBooleanFlag('ENABLE_SCHEDULER', env);
}

/**
 * ENABLE_CRAWLER_WORKER=false keeps `server.ts` from starting the crawler worker (the RSS parse runs on the event loop,
 * so a deployment with a separate `worker.ts` container keeps it off the API / Socket.IO process). Same accepted values
 * and default (enabled) as ENABLE_SCHEDULER. Only `server.ts` reads it; `worker.ts` always starts the worker.
 */
export function isCrawlerWorkerEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return readBooleanFlag('ENABLE_CRAWLER_WORKER', env);
}

/**
 * Only `true` / `false` are accepted; unset or empty means enabled. Any other value (a typo such as `0` or `no`) must
 * not silently decide who runs what: in production it is treated as `false` (fail-closed) with an error log, so that
 * the operator notices; elsewhere it falls back to enabled with a warning.
 */
function readBooleanFlag(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '' || raw === 'true') return true;
  if (raw === 'false') return false;
  if (env['NODE_ENV'] === 'production') {
    logger.error(`${name} must be "true" or "false"; treating it as false`, {
      value: env[name],
    });
    return false;
  }
  logger.warn(
    `${name} must be "true" or "false"; using the default (enabled)`,
    {
      value: env[name],
    }
  );
  return true;
}

export class CrawlerScheduler {
  private tasks: Map<string, cron.ScheduledTask> = new Map();
  private running = false;

  /**
   * Start the scheduler
   */
  start() {
    if (this.running) {
      logger.debug('Crawler scheduler is already running');
      return;
    }

    if (!isSchedulerEnabled()) {
      logger.info('Crawler scheduler disabled (ENABLE_SCHEDULER=false)');
      return;
    }

    // The per-feed time budget and the interval shown on the news feeds screen assume the default
    if (CRON_SCHEDULES.RSS_SYNC !== DEFAULT_RSS_CRON)
      logger.warn(
        'RSS_CRON differs from the default (every 30 minutes); the news feed run-time budget assumes a tick of at least 30 minutes',
        { cron: CRON_SCHEDULES.RSS_SYNC }
      );

    logger.debug('Starting crawler scheduler...');
    const queueManager = getQueueManager();
    const crawlerQueue = queueManager.getQueue(QUEUE_NAMES.CRAWLER);

    // Schedule RSS feeds sync. One job per tick: the job carries no feed, and processRSSFetchJob decides the list
    // (the registered, active RSS feeds), so one job reads every feed once.
    const rssTask = cron.schedule(CRON_SCHEDULES.RSS_SYNC, async () => {
      logger.debug('Scheduling RSS sync job...');
      try {
        await crawlerQueue.add(
          JOB_NAMES.FETCH_RSS,
          { timestamp: new Date().toISOString() },
          scheduledJobOptions('rss-sync')
        );
      } catch (error) {
        logger.error('Failed to schedule RSS sync:', {
          error: (error as Error).message,
        });
      }
    });
    this.tasks.set('rss-sync', rssTask);

    // Schedule cleanup
    const cleanupTask = cron.schedule(CRON_SCHEDULES.CLEANUP, async () => {
      logger.debug('Scheduling cleanup job...');
      try {
        const analyticsQueue = queueManager.getQueue(QUEUE_NAMES.ANALYTICS);
        await analyticsQueue.add(
          JOB_NAMES.CLEANUP_OLD_DATA,
          { daysToKeep: 90 },
          scheduledJobOptions('cleanup')
        );
      } catch (error) {
        logger.error('Failed to schedule cleanup:', {
          error: (error as Error).message,
        });
      }
    });
    this.tasks.set('cleanup', cleanupTask);

    // Start all tasks
    this.tasks.forEach((task, name) => {
      task.start();
      logger.debug(`Started scheduled task: ${name}`);
    });

    this.running = true;
    logger.debug('Crawler scheduler started successfully');
  }

  /**
   * Stop the scheduler
   */
  stop() {
    if (!this.running) {
      logger.debug('Crawler scheduler is not running');
      return;
    }

    logger.debug('Stopping crawler scheduler...');
    this.tasks.forEach((task, name) => {
      task.stop();
      logger.debug(`Stopped scheduled task: ${name}`);
    });

    this.tasks.clear();
    this.running = false;
    logger.debug('Crawler scheduler stopped');
  }

  /**
   * Check if scheduler is running
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Get scheduler status
   */
  getStatus() {
    const taskStatuses: Record<string, string> = {};
    this.tasks.forEach((_task, name) => {
      // node-cron tasks don't have getStatus, check if task is scheduled
      taskStatuses[name] = 'scheduled';
    });

    return {
      isRunning: this.isRunning,
      tasks: taskStatuses,
    };
  }

  /**
   * Manually trigger a specific job
   */
  async triggerJob(jobName: string, options?: any) {
    const queueManager = getQueueManager();
    const crawlerQueue = queueManager.getQueue(QUEUE_NAMES.CRAWLER);

    switch (jobName) {
      case 'rss':
        await crawlerQueue.add(
          JOB_NAMES.FETCH_RSS,
          { timestamp: new Date().toISOString(), manual: true },
          DEFAULT_JOB_OPTIONS
        );
        break;
      case 'cleanup':
        const analyticsQueue = queueManager.getQueue(QUEUE_NAMES.ANALYTICS);
        await analyticsQueue.add(
          JOB_NAMES.CLEANUP_OLD_DATA,
          { daysToKeep: 90, manual: true },
          DEFAULT_JOB_OPTIONS
        );
        break;
      default:
        throw new Error(`Unknown job: ${jobName}`);
    }

    logger.debug(`Manually triggered job: ${jobName}`);
  }
}

// Export singleton instance
export const crawlerScheduler = new CrawlerScheduler();

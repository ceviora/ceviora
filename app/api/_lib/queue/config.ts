/**
 * BullMQ Queue Configuration
 * Central configuration for all job queues
 */

import { ConnectionOptions } from 'bullmq';
import { getBullMQConnection } from '@/lib/config/redis.config';

// Centralized Redis configuration (lib/config/redis.config.ts). Resolving it only reads env; it does not connect.
export const REDIS_CONFIG: ConnectionOptions = getBullMQConnection();

// Queue names
export const QUEUE_NAMES = {
  CRAWLER: 'crawler',
  ANALYTICS: 'analytics',
} as const;

// Job names
export const JOB_NAMES = {
  FETCH_RSS: 'fetch-rss',
  CLEANUP_OLD_DATA: 'cleanup-old-data',
} as const;

// Default job options
export const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 5000,
  },
  removeOnComplete: {
    age: 3600, // Keep completed jobs for 1 hour
    count: 100, // Keep max 100 completed jobs
  },
  // There is no dead-letter queue: a failed job is kept for 7 days (for a look at the failure), then removed
  removeOnFail: { age: 7 * 24 * 3600 },
};

/** The RSS job's default: every 30 minutes. The news feed budget (rss-crawler.ts) and the admin screen assume it. */
export const DEFAULT_RSS_CRON = '*/30 * * * *';

// Cron schedules
export const CRON_SCHEDULES = {
  RSS_SYNC: process.env['RSS_CRON'] || DEFAULT_RSS_CRON, // Every 30 minutes
  CLEANUP: '0 0 * * *', // Daily at midnight
};

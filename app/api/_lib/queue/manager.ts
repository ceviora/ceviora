/**
 * BullMQ Queue Manager
 * Manages all queues and workers for the application
 */

import { Queue, Worker, QueueEvents, Job } from 'bullmq';
import type Redis from 'ioredis';
import { guardBullmqClose } from '@/lib/config/bullmq-close-guard';
import { endsWithin } from '@/app/lib/shutdown';
import {
  createRedisClient,
  getBullMQConnection,
} from '@/lib/config/redis.config';
import { REDIS_CONFIG, QUEUE_NAMES } from './config';
import {
  queueJobsAdded,
  queueJobsCompleted,
  queueJobsFailed,
  queueJobsStalled,
  queueSize,
  queueJobDuration,
  queueProcessingRate,
  queueWorkerUtilization,
  queueHealthStatus,
} from '../../../lib/monitoring/metrics';
import { traceQueueOperation } from '../../../lib/monitoring/tracing';
import { logger, createLogger } from '../../../lib/monitoring/logger';
import { getErrorMessage } from '@/app/lib/type-utils';

// Singleton instance
let queueManager: QueueManager | null = null;

/** How long the shutdown waits for the connections of the queues, once the jobs have ended. */
const CONNECTIONS_CLOSE_LIMIT_MS = 2_000;

export class QueueManager {
  private queues: Map<string, Queue> = new Map();
  private workers: Map<string, Worker> = new Map();
  private queueEvents: Map<string, QueueEvents> = new Map();
  private redis: Redis;
  private metricsCollectionInterval: NodeJS.Timeout | null = null;
  private jobStartTimes: Map<string, number> = new Map();

  constructor() {
    this.redis = createRedisClient({
      ...getBullMQConnection(),
      label: 'queue-manager',
    });
    this.startMetricsCollection();

    logger.info('Queue manager initialized', {
      component: 'queue-manager',
      operation: 'initialize',
      metadata: {
        redisConfig: {
          host: (REDIS_CONFIG as any).host || 'localhost',
          port: (REDIS_CONFIG as any).port,
        },
      },
    });
  }

  /**
   * Get or create a queue
   */
  getQueue(name: string): Queue {
    if (!this.queues.has(name)) {
      const queue = new Queue(name, {
        connection: REDIS_CONFIG,
        defaultJobOptions: {
          removeOnComplete: {
            age: 3600, // 1 hour
            count: 100,
          },
          removeOnFail: {
            age: 86400, // 24 hours
          },
        },
      });

      // Set up queue event listeners for metrics
      this.setupQueueMetrics(queue, name);

      this.queues.set(name, guardBullmqClose(queue));
    }
    return this.queues.get(name)!;
  }

  /**
   * Add a job to a queue with metrics tracking
   */
  async addJob(
    queueName: string,
    jobName: string,
    jobData: any,
    options?: any
  ) {
    return traceQueueOperation(
      'add',
      queueName,
      'unknown', // Job ID not yet available
      jobName,
      async () => {
        const queue = this.getQueue(queueName);
        const job = await queue.add(jobName, jobData, options);

        // Track job added metric
        queueJobsAdded.inc({
          queue_name: queueName,
          job_type: jobName,
        });

        return job;
      },
      {
        'job.data_size': JSON.stringify(jobData).length,
        'job.priority': options?.priority,
        'job.delay': options?.delay,
      }
    );
  }

  /**
   * Create a worker for processing jobs
   */
  createWorker(
    name: string,
    processor: (job: any) => Promise<any>,
    options?: any
  ): Worker {
    if (this.workers.has(name)) {
      throw new Error(`Worker ${name} already exists`);
    }

    // Wrap processor with metrics tracking and logging
    const wrappedProcessor = async (job: Job) => {
      const startTime = Date.now();
      const jobKey = `${name}:${job.id}`;
      this.jobStartTimes.set(jobKey, startTime);

      const jobLogger = createLogger({
        component: 'queue-worker',
        correlationId: job.id,
        metadata: {
          queueName: name,
          jobType: job.name,
          jobId: job.id,
        },
      });

      jobLogger.info(`Starting job processing`, {
        operation: 'job-start',
        metadata: {
          attemptsMade: job.attemptsMade,
          priority: job.opts?.priority,
        },
      });

      try {
        const result = await processor(job);

        // Track successful completion
        const duration = (Date.now() - startTime) / 1000;
        queueJobsCompleted.inc({
          queue_name: name,
          job_type: job.name,
        });
        queueJobDuration.observe(
          {
            queue_name: name,
            job_type: job.name,
            status: 'completed',
          },
          duration
        );

        jobLogger.info(`Job completed successfully`, {
          operation: 'job-complete',
          duration: duration * 1000,
        });

        this.jobStartTimes.delete(jobKey);
        return result;
      } catch (error) {
        // Track failed completion
        const duration = (Date.now() - startTime) / 1000;
        queueJobsFailed.inc({
          queue_name: name,
          job_type: job.name,
          error_type:
            error instanceof Error ? error.constructor.name : 'UnknownError',
        });
        queueJobDuration.observe(
          {
            queue_name: name,
            job_type: job.name,
            status: 'failed',
          },
          duration
        );

        jobLogger.error(
          `Job processing failed`,
          {
            operation: 'job-failed',
            metadata: {
              attemptsMade: job.attemptsMade,
              maxRetries: job.opts?.attempts,
            },
          },
          error instanceof Error ? error : new Error(String(error))
        );

        this.jobStartTimes.delete(jobKey);
        throw error;
      }
    };

    const worker = guardBullmqClose(
      new Worker(name, wrappedProcessor, {
        connection: REDIS_CONFIG,
        ...options,
      })
    );

    // Set up worker event listeners for additional metrics
    this.setupWorkerMetrics(worker, name);

    this.workers.set(name, worker);
    return worker;
  }

  /**
   * Get queue events for monitoring
   */
  getQueueEvents(name: string): QueueEvents {
    if (!this.queueEvents.has(name)) {
      const events = guardBullmqClose(
        new QueueEvents(name, {
          connection: REDIS_CONFIG,
        })
      );
      this.queueEvents.set(name, events);
    }
    return this.queueEvents.get(name)!;
  }

  /**
   * Get queue statistics
   */
  async getQueueStats(name: string) {
    const queue = this.getQueue(name);
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      queue.getWaitingCount(),
      queue.getActiveCount(),
      queue.getCompletedCount(),
      queue.getFailedCount(),
      queue.getDelayedCount(),
    ]);

    return {
      name,
      waiting,
      active,
      completed,
      failed,
      delayed,
      total: waiting + active + delayed,
    };
  }

  /**
   * Pause a queue
   */
  async pauseQueue(name: string) {
    const queue = this.getQueue(name);
    await queue.pause();
  }

  /**
   * Resume a queue
   */
  async resumeQueue(name: string) {
    const queue = this.getQueue(name);
    await queue.resume();
  }

  /**
   * Clean up old jobs
   */
  async cleanQueue(name: string, grace: number = 0) {
    const queue = this.getQueue(name);
    await queue.clean(grace, 100, 'completed');
    await queue.clean(grace, 100, 'failed');
  }

  /**
   * Set up queue-level metrics tracking
   */
  private setupQueueMetrics(_queue: Queue, queueName: string) {
    // Get queue events for listening to queue-level events
    const queueEvents = this.getQueueEvents(queueName);

    queueEvents.on('stalled', () => {
      queueJobsStalled.inc({
        queue_name: queueName,
        job_type: 'unknown', // Job type not available in stalled event
      });
    });
  }

  /**
   * Set up worker-level metrics tracking
   */
  private setupWorkerMetrics(worker: Worker, queueName: string) {
    const workerLogger = createLogger({
      component: 'queue-worker',
      metadata: { queueName },
    });

    worker.on('stalled', (jobId: string) => {
      workerLogger.warn(`Job stalled`, {
        operation: 'job-stalled',
        metadata: { jobId },
      });
    });

    worker.on('error', (error: Error) => {
      workerLogger.error(
        `Worker error occurred`,
        {
          operation: 'worker-error',
        },
        error
      );
    });

    worker.on('ready', () => {
      workerLogger.info(`Worker ready`, {
        operation: 'worker-ready',
      });
    });

    worker.on('closed', () => {
      workerLogger.info(`Worker closed`, {
        operation: 'worker-closed',
      });
    });
  }

  /**
   * Start periodic metrics collection
   */
  private startMetricsCollection() {
    // Clear existing interval if any
    if (this.metricsCollectionInterval) {
      clearInterval(this.metricsCollectionInterval);
    }

    // Collect metrics every 15 seconds
    this.metricsCollectionInterval = setInterval(async () => {
      await this.collectQueueMetrics();
    }, 15000);

    // Collect initial metrics
    this.collectQueueMetrics().catch(error => {
      logger.error('Initial queue metrics collection failed', {
        error: getErrorMessage(error),
      });
    });
  }

  /**
   * Collect and update queue metrics
   */
  private async collectQueueMetrics(): Promise<void> {
    try {
      const queueNames = Array.from(this.queues.keys());
      for (const name of queueNames) {
        const stats = await this.getQueueStats(name);

        // Update queue size metrics
        queueSize.set({ queue_name: name, status: 'waiting' }, stats.waiting);
        queueSize.set({ queue_name: name, status: 'active' }, stats.active);
        queueSize.set(
          { queue_name: name, status: 'completed' },
          stats.completed
        );
        queueSize.set({ queue_name: name, status: 'failed' }, stats.failed);
        queueSize.set({ queue_name: name, status: 'delayed' }, stats.delayed);

        // Calculate and update processing rate
        const processingRate = await this.calculateProcessingRate(name);
        queueProcessingRate.set({ queue_name: name }, processingRate);

        // Calculate worker utilization
        const workerUtil = await this.calculateWorkerUtilization(name);
        queueWorkerUtilization.set({ queue_name: name }, workerUtil);

        // Determine queue health
        const isHealthy = await this.isQueueHealthy(name, stats);
        queueHealthStatus.set({ queue_name: name }, isHealthy ? 1 : 0);
      }
    } catch (error) {
      logger.error(
        'Failed to collect queue metrics',
        {
          component: 'queue-manager',
          operation: 'metrics-collection',
        },
        error instanceof Error ? error : new Error(String(error))
      );
    }
  }

  /**
   * Calculate processing rate for a queue
   */
  private async calculateProcessingRate(queueName: string): Promise<number> {
    try {
      // This is a simplified calculation
      // In production, you might want to track this over time windows
      const stats = await this.getQueueStats(queueName);
      const activeJobs = stats.active;

      // Estimate rate based on active jobs and average processing time
      // This is approximate - real implementation might track completed jobs over time
      return activeJobs > 0 ? activeJobs / 60 : 0; // jobs per second approximation
    } catch (error) {
      logger.error(`Error calculating processing rate for ${queueName}:`, {
        error: (error as Error).message,
        queueName,
      });
      return 0;
    }
  }

  /**
   * Calculate worker utilization
   */
  private async calculateWorkerUtilization(queueName: string): Promise<number> {
    try {
      const worker = this.workers.get(queueName);
      if (!worker) return 0;

      const stats = await this.getQueueStats(queueName);
      const activeJobs = stats.active;
      const concurrency = (worker as any).opts?.concurrency || 1;

      return concurrency > 0 ? (activeJobs / concurrency) * 100 : 0;
    } catch (error) {
      logger.error(`Error calculating worker utilization for ${queueName}:`, {
        error: (error as Error).message,
        queueName,
      });
      return 0;
    }
  }

  /**
   * Check if queue is healthy
   */
  private async isQueueHealthy(
    queueName: string,
    stats: any
  ): Promise<boolean> {
    try {
      // Queue is considered healthy if:
      // 1. Not too many failed jobs
      // 2. Not too many jobs waiting for too long
      // 3. Workers are processing jobs (if there are active jobs)

      const failureRate = stats.failed / (stats.completed + stats.failed + 1);
      const hasExcessiveFailures = failureRate > 0.1; // More than 10% failure rate

      const hasExcessiveWaiting = stats.waiting > 1000; // More than 1000 waiting jobs

      const worker = this.workers.get(queueName);
      const hasStuckJobs =
        worker &&
        stats.active > 0 &&
        stats.active === (await this.getQueueStats(queueName)).active;

      return !hasExcessiveFailures && !hasExcessiveWaiting && !hasStuckJobs;
    } catch (error) {
      logger.error(`Error checking queue health for ${queueName}:`, {
        error: (error as Error).message,
        queueName,
      });
      return false;
    }
  }

  /**
   * Get detailed queue metrics for external consumption
   */
  async getQueueMetrics(queueName?: string): Promise<any> {
    if (queueName) {
      const stats = await this.getQueueStats(queueName);
      const processingRate = await this.calculateProcessingRate(queueName);
      const workerUtil = await this.calculateWorkerUtilization(queueName);
      const isHealthy = await this.isQueueHealthy(queueName, stats);

      return {
        ...stats,
        processingRate,
        workerUtilization: workerUtil,
        isHealthy,
      };
    } else {
      const allStats = [];
      for (const name of Object.values(QUEUE_NAMES)) {
        allStats.push(await this.getQueueMetrics(name));
      }
      return allStats;
    }
  }

  /**
   * Get Redis connection for direct access
   */
  getConnection(): Redis {
    return this.redis;
  }

  /**
   * Gracefully shutdown all workers and queues
   */
  async shutdown(): Promise<void> {
    // Stop metrics collection
    if (this.metricsCollectionInterval) {
      clearInterval(this.metricsCollectionInterval);
      this.metricsCollectionInterval = null;
    }

    // Close all workers at once: each stops taking jobs now and waits for the ones that are running
    await Promise.all(
      Array.from(this.workers, async ([name, worker]) => {
        logger.info(`Closing worker`, {
          component: 'queue-manager',
          operation: 'shutdown',
          metadata: { workerName: name },
        });
        // (one that fails must not end the wait for the others)
        await worker
          .close()
          .catch(error =>
            logger.error(`Closing worker ${name} failed`, error as Error)
          );
      })
    );

    // No job runs any more. Without Redis a QueueEvents never closes, and nothing is lost when it is left open
    const rest = [...this.queueEvents.values(), ...this.queues.values()];
    if (
      !(await endsWithin(
        Promise.allSettled(rest.map(async connection => connection.close())),
        CONNECTIONS_CLOSE_LIMIT_MS
      ))
    )
      logger.warn('The connections of the queues did not close in time', {
        component: 'queue-manager',
        operation: 'shutdown',
      });

    // Close Redis connection
    this.redis.disconnect();

    // Clear all maps
    this.workers.clear();
    this.queueEvents.clear();
    this.queues.clear();
    this.jobStartTimes.clear();
  }
}

/**
 * Get the singleton queue manager instance
 */
export function getQueueManager(): QueueManager {
  if (!queueManager) {
    queueManager = new QueueManager();
  }
  return queueManager;
}

/**
 * Add a job to a queue with automatic metrics tracking
 */
export async function addJobWithMetrics(
  queueName: string,
  jobName: string,
  jobData: any,
  options?: any
) {
  return getQueueManager().addJob(queueName, jobName, jobData, options);
}

/**
 * The shape the retention workers share: one BullMQ worker with concurrency 1 on its own queue, and a Job Scheduler
 * with a fixed id that fires once a day (so a restart or a second worker process does not add a second schedule).
 * `enabled` is checked when a job runs too: a job left in Redis from when the switch was on must do nothing once it
 * is off. Importing this connects to nothing; the queue manager is loaded at `start()`.
 */
import type { Worker } from 'bullmq';
import { logger } from '@/app/lib/monitoring/logger';

export interface DailyJobOptions<R> {
  queue: string;
  schedulerId: string;
  /** UTC. */
  cron: string;
  /** Name of the job (default: the queue's name). */
  jobName?: string;
  enabled: (env?: NodeJS.ProcessEnv) => boolean;
  run: () => Promise<R>;
  /** The log line at `start()`. */
  scheduledMessage: string;
  /**
   * The warning logged at startup when the job is off in production (a job whose table grows without a bound while
   * it is off), or null for a job that may stay off. Every job says which, so a new one cannot forget the warning.
   */
  offInProductionWarning: string | null;
}

export interface DailyJob<R> {
  /** One run, as the queue's worker calls it. Null while disabled. */
  process: () => Promise<R | null>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** Logs `offInProductionWarning` when NODE_ENV is production and the job is off. worker.ts calls it at startup. */
  warnIfOff: (env?: NodeJS.ProcessEnv) => void;
}

export function scheduleDailyJob<R>(options: DailyJobOptions<R>): DailyJob<R> {
  let worker: Worker | null = null;
  const process = async () => (options.enabled() ? options.run() : null);
  return {
    process,
    async start() {
      if (worker) return;
      const { getQueueManager } = await import('@/app/api/_lib/queue/manager');
      const manager = getQueueManager();
      worker = manager.createWorker(options.queue, async () => process(), {
        concurrency: 1,
      });
      await manager.getQueue(options.queue).upsertJobScheduler(
        options.schedulerId,
        { pattern: options.cron, tz: 'UTC' },
        {
          name: options.jobName ?? options.queue,
          data: {},
          opts: {
            removeOnComplete: { count: 30 },
            removeOnFail: { age: 7 * 24 * 3600 },
            attempts: 1,
          },
        }
      );
      logger.info(options.scheduledMessage, {
        metadata: { cron: options.cron },
      });
    },
    async stop() {
      if (!worker) return;
      await worker.close();
      worker = null;
    },
    // `process` here is the job runner above, so the default env is read from globalThis
    warnIfOff(env: NodeJS.ProcessEnv = globalThis.process.env) {
      const warning = options.offInProductionWarning;
      if (warning && env['NODE_ENV'] === 'production' && !options.enabled(env))
        logger.warn(warning);
    },
  };
}

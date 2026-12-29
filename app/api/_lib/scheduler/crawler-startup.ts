/**
 * The crawler startup of `server.ts` (the one place that starts them in the web process), with the
 * collaborators injected so that the flags can be tested: a component whose flag is `false` is not started and is not a
 * failure; an enabled one that is not running afterwards is.
 */
import {
  isCrawlerWorkerEnabled,
  isSchedulerEnabled,
} from './crawler-scheduler';

interface Startable {
  start(): Promise<void> | void;
  isRunning(): boolean;
}

interface StartupLog {
  debug(message: string): void;
  warn(message: string): void;
}

export async function startCrawlerComponents({
  scheduler,
  worker,
  env = process.env,
  log,
}: {
  scheduler: Startable;
  worker: Startable;
  env?: NodeJS.ProcessEnv;
  log: StartupLog;
}): Promise<{ schedulerEnabled: boolean; workerEnabled: boolean }> {
  const schedulerEnabled = isSchedulerEnabled(env);
  const workerEnabled = isCrawlerWorkerEnabled(env);

  if (!schedulerEnabled && !workerEnabled) {
    // Nothing crawls here: the deployment must run a worker.ts process (docs/docker.md)
    log.warn(
      '> This process does not crawl (ENABLE_SCHEDULER=false and ENABLE_CRAWLER_WORKER=false). A worker.ts process is required, or no news feed is fetched.'
    );
  }

  if (schedulerEnabled) await scheduler.start();
  if (workerEnabled) await worker.start();

  const schedulerRunning = scheduler.isRunning();
  const workerRunning = worker.isRunning();
  if (
    (schedulerEnabled && !schedulerRunning) ||
    (workerEnabled && !workerRunning)
  ) {
    throw new Error(
      `Crawler startup verification failed - Scheduler: ${schedulerEnabled ? schedulerRunning : 'disabled'}, Worker: ${workerEnabled ? workerRunning : 'disabled'}`
    );
  }

  log.debug('> All scheduler components verified and running');
  log.debug(
    `> - Crawler scheduler: ${schedulerEnabled ? schedulerRunning : 'disabled'}`
  );
  log.debug(
    `> - Crawler worker: ${workerEnabled ? workerRunning : 'disabled'}`
  );
  return { schedulerEnabled, workerEnabled };
}

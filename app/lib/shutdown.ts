/**
 * The end of a process on SIGTERM / SIGINT: one place, called by the entry points (server.ts, worker.ts). A module must
 * not end the process on a signal of its own: whoever is first ends it for all, and the jobs that are running are cut
 * off (BullMQ starts them again after 30 to 60 seconds, and gives up on one that this happens to twice).
 */
import { logger } from '@/app/lib/monitoring/logger';

/**
 * How long the worker waits for its jobs. Shorter than `stop_grace_period` of the worker in docker-compose.yml (60 s),
 * after which Docker kills it. The limit is needed: without Redis, `close()` of BullMQ may never end.
 */
export const WORKER_STOP_LIMIT_MS = 50_000;
/** Of that, how long it waits for a start that is still going on (it takes less than a second when Redis is there). */
export const START_WAIT_MS = 5_000;
/** The same for the server, below the 10 s that Docker gives by default. */
export const SERVER_STOP_LIMIT_MS = 8_000;
/**
 * A Ctrl+C can arrive twice: from the terminal and from `tsx watch`, which passes it on. Only one that comes later than
 * this is the user's second.
 */
const SECOND_SIGNAL_AFTER_MS = 500;
/** Then the database connections are closed, but not waited for longer than this. */
const LAST_LIMIT_MS = 1_000;

export interface ShutdownOptions {
  /** Stops taking work and waits for what is running. */
  stop: () => Promise<void>;
  limitMs: number;
  /** What the work needs until its end (the database connections). */
  last: () => Promise<unknown>;
  exit?: (code: number) => void;
}

/** Waits for a promise, but not longer than the limit. False: the limit came first. */
export async function endsWithin(
  promise: Promise<unknown>,
  limitMs: number
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), limitMs);
  });
  const inTime = await Promise.race([promise.then(() => true), limit]);
  clearTimeout(timer);
  return inTime;
}

/** Runs one step within its limit. An error of it is logged and is an end. */
const within = (
  what: string,
  run: () => Promise<unknown>,
  limitMs: number
): Promise<boolean> =>
  endsWithin(
    (async () => {
      try {
        await run();
      } catch (error) {
        logger.error(`Shutdown: ${what} failed`, error as Error);
      }
    })(),
    limitMs
  );

/** Runs the shutdown: `stop`, then `last`, then the exit. */
export async function shutDown({
  stop,
  limitMs,
  last,
  exit = code => process.exit(code),
}: ShutdownOptions): Promise<void> {
  if (!(await within('stopping the work', stop, limitMs)))
    logger.warn('Shutdown: the work did not end in time and is cut off', {
      metadata: { limitMs },
    });
  await within('closing the database', last, LAST_LIMIT_MS);
  exit(0);
}

/**
 * Shuts down on the first SIGTERM or SIGINT. A second Ctrl+C does not wait any longer. (`tsx watch` of `pnpm dev` and
 * `pnpm worker:dev` kills the process 5 seconds after it restarts it, whatever still runs.)
 */
export function shutDownOnSignal(options: ShutdownOptions): void {
  let startedAt: number | null = null;
  const { exit = code => process.exit(code) } = options;
  const onSignal = (signal: 'SIGTERM' | 'SIGINT') => {
    if (startedAt === null) {
      startedAt = performance.now();
      logger.info('Shutdown: signal received', { metadata: { signal } });
      void shutDown(options);
    } else if (
      signal === 'SIGINT' &&
      performance.now() - startedAt > SECOND_SIGNAL_AFTER_MS
    )
      exit(130);
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
}

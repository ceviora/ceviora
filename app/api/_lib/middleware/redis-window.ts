/**
 * The two Redis sliding-window limiters (rateLimiter.ts, unified-rate-limiter.ts) count a request here only: the
 * pipeline [zremrangebyscore, zadd, zcard, expire] is built and read (the reply by position) in one function, and so are
 * the decision and the removal of a refused request.
 */
import { Counter } from 'prom-client';
import type { Redis } from 'ioredis';
import { createRedisClient } from '@/lib/config/redis.config';
import { logger } from '@/app/lib/monitoring/logger';
import { intEnv, type IntEnvSpec } from '@/lib/config/int-env';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

const ZCARD_INDEX = 2;

/**
 * The number of requests in the window (the `zcard` reply). ioredis resolves `exec()` with `[error, value]` per command
 * (not a rejection) when Redis refuses a write (OOM, MISCONF, READONLY, LOADING) or the stream cannot be written, so a
 * failed command or a reply that is not a number throws: the caller then counts in memory instead of reading 0 and
 * letting every request through.
 */
export function windowCount(
  results: Array<[Error | null, unknown]> | null
): number {
  if (!results) {
    throw new Error('Redis pipeline failed');
  }
  const failed = results.find(([error]) => error);
  if (failed?.[0]) {
    throw failed[0];
  }
  const count = results[ZCARD_INDEX]?.[1];
  if (typeof count !== 'number' || !Number.isFinite(count)) {
    throw new Error('Redis pipeline returned no count');
  }
  return count;
}

/**
 * How long one command of a fail-fast Redis client may wait for its reply (ms). The clients are the two limiters and
 * the account lockout: the setting applies to all three. A Redis that stays connected but stops answering (a long Lua
 * script, a stopped host, a partition without RST) would otherwise hold `pipeline.exec()` until TCP gives up, and every
 * request that goes through a limiter with it. A command that times out is answered with an error in the `exec()`
 * reply, which `windowCount` throws, so the check counts in memory (fail-closed, never open); the lockout reports the
 * identifier as locked.
 * 300 ms: a pipeline of four commands takes about a millisecond on a healthy Redis, so this is several hundred times
 * the normal time, and it leaves room for an event loop that is late (the timer runs on the loop, so a loop that stalls
 * for longer than the timeout also times out a Redis that did answer; near the 50 ms floor that gives false
 * timeouts). It is still short enough to bound the wait of each request during an outage.
 * It is also the cap of the wait for the first connection of each client (`firstConnection`): the first check of a
 * client may wait up to this for the connection, then up to this again for its reply.
 */
const LIMITER_REDIS_COMMAND_TIMEOUT: IntEnvSpec = {
  name: 'RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS',
  min: 50,
  max: 5000,
  fallback: 300,
};

/**
 * The options of a fail-fast Redis client of the request path (the two limiters and the account lockout): no offline
 * queue and one retry (down: answer at once from the fallback, except the first check of a client, which waits for
 * its first connection up to the command timeout), a command that gets no reply gives up, and a command that was not
 * answered is not sent again after a reconnect (`autoResendUnfulfilledCommands: false`; the fallback has
 * already decided the check, and a ZADD sent again would count it twice). Limit: a Redis that was busy (a long Lua
 * script) may still apply input it had already received, after the timeout; that ZADD cannot be stopped from here.
 * Only these clients use this; `commandTimeout` must never reach a BullMQ connection (it would cut its blocking
 * commands).
 */
export function failFastRedisOptions(label: string) {
  return {
    label,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: intEnv(LIMITER_REDIS_COMMAND_TIMEOUT),
    autoResendUnfulfilledCommands: false,
    // A Redis process that is frozen (SIGSTOP, a paused container, a frozen VM) keeps the TCP connection open and does
    // not answer a FIN, so ending the stream does not close it: ioredis destroys a stream that is still open this long
    // after `disconnect(true)` (its default is 2 s, long enough for each check to wait for the timeout and for the
    // queue to grow). `socketTimeout` is not used: ioredis 5.11 does not clear its timer when the connection closes, so
    // the timer of an old connection could destroy the new one.
    disconnectTimeout: DISCONNECT_TIMEOUT_MS,
  };
}

const DISCONNECT_TIMEOUT_MS = 100;

/** The message ioredis gives a command that got no reply within `commandTimeout` */
const COMMAND_TIMED_OUT = 'Command timed out';

// Clients being reconnected now: one timed-out batch must not call disconnect again for each of its commands
const reconnecting = new WeakSet<Redis>();
// When each client last became ready (see reconnectAfterTimeout)
const readyAt = new WeakMap<Redis, number>();

/**
 * Remember when `redis` becomes ready, so that a timeout of a command of the previous connection is not taken for one
 * of the new connection. Only `createFailFastRedisClient` calls it (a new client must come from there, so that it is
 * never made without it); a client that is not tracked is treated as one whose connection is old. Never throws.
 */
function trackReady(redis: Redis): void {
  try {
    let first = true;
    redis.on('ready', () => {
      // The first connection has no earlier one whose command timers could still fire: recording it would make a
      // timeout right after the first ready look like the old connection's, and skip the reconnect it needs
      if (first) {
        first = false;
        return;
      }
      readyAt.set(redis, Date.now());
    });
  } catch {
    // A client that cannot be watched is handled as an old connection
  }
}

// The first connection attempt of each client, shared by every check that arrives while it is under way
const firstAttempt = new WeakMap<Redis, Promise<void>>();

const noop = () => {};

/**
 * Before the first command of a client that has never connected (`status === 'wait'`: it connects lazily, and has no
 * offline queue), start its connection and return a promise that settles when the attempt ends or after the command
 * timeout, whichever is first. Without it the first command of every process fails at once while the client is still
 * connecting, and the first check goes to the fallback (or, for the account lockout, reads "unknown"). Only that one
 * attempt is waited for: a client that is connecting again after a drop, or one that has given up, returns null and its
 * check is answered at once as before. Never throws, never rejects.
 */
export function firstConnection(redis: Redis): Promise<void> | null {
  try {
    const pending = firstAttempt.get(redis);
    if (pending) return pending;
    if (redis.status !== 'wait' || typeof redis.connect !== 'function') {
      return null;
    }
    // connect() first: if it throws, no timer has been started
    const connecting = redis.connect().then(noop, noop);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>(resolve => {
      timer = setTimeout(resolve, intEnv(LIMITER_REDIS_COMMAND_TIMEOUT));
    });
    const attempt = Promise.race([connecting, cap]).finally(() => {
      clearTimeout(timer);
      firstAttempt.delete(redis);
    });
    firstAttempt.set(redis, attempt);
    return attempt;
  } catch {
    return null;
  }
}

/**
 * A Redis client of the request path (a limiter or the account lockout): made with `failFastRedisOptions`, and its
 * ready times tracked (`trackReady`), in one call so that no caller can have one without the other. Not for BullMQ
 * (`commandTimeout` would cut its blocking commands): a queue connection comes from `getBullMQConnection()`.
 */
export function createFailFastRedisClient(label: string): Redis {
  const client = createRedisClient(failFastRedisOptions(label));
  trackReady(client);
  return client;
}

/**
 * After a command timed out on a client that is still `ready` (connected, not answering): drop the connection and
 * reconnect. A timed-out command stays in ioredis' command queue until a reply comes, so without this the queue (and the
 * wait of every check) would grow for as long as Redis is silent. While it reconnects there is no offline queue, so
 * each check goes to the fallback at once; the ready check of the new connection is the probe that tells when Redis
 * answers again. Any other error, and a client that is not ready, is left alone. A command of the old connection keeps
 * its timer after a reconnect, so a timeout that arrives within `commandTimeout` of the new connection becoming ready
 * is the old one's and does not drop the new connection. Never throws.
 */
export function reconnectAfterTimeout(redis: Redis, error: unknown): void {
  try {
    if (!(error instanceof Error) || error.message !== COMMAND_TIMED_OUT) {
      return;
    }
    if (redis.status !== 'ready' || reconnecting.has(redis)) return;
    const since = readyAt.get(redis);
    if (
      since !== undefined &&
      Date.now() - since < intEnv(LIMITER_REDIS_COMMAND_TIMEOUT)
    ) {
      return;
    }
    reconnecting.add(redis);
    redis.once('ready', () => reconnecting.delete(redis));
    redis.disconnect(true);
  } catch {
    reconnecting.delete(redis);
  }
}

export interface WindowAdd {
  key: string;
  /** The time of the request, in milliseconds: its score */
  now: number;
  windowMs: number;
  /** The member added for this request; the same string is removed again when the request is refused */
  member: string;
  /** The expiry of the key, in seconds */
  ttlSeconds: number;
}

/**
 * Drop the entries older than the window, add this request, and return the number of requests in the window
 * (this one included). Throws on any failed command or a missing count (see windowCount).
 */
export async function addToWindow(
  redis: Redis,
  { key, now, windowMs, member, ttlSeconds }: WindowAdd
): Promise<number> {
  await firstConnection(redis);
  const pipeline = redis.pipeline();
  pipeline.zremrangebyscore(key, '-inf', now - windowMs);
  pipeline.zadd(key, now, member);
  pipeline.zcard(key); // ZCARD_INDEX
  pipeline.expire(key, ttlSeconds);
  try {
    return windowCount(await pipeline.exec());
  } catch (error) {
    reconnectAfterTimeout(redis, error);
    throw error;
  }
}

/**
 * Remove the member of a refused request. A failure is logged and does not change the answer: the request stays
 * refused (throwing would send it to a fresh in-memory window that lets it through).
 */
export async function removeRefused(
  redis: Redis,
  key: string,
  member: string
): Promise<void> {
  try {
    await redis.zrem(key, member);
  } catch (error) {
    reconnectAfterTimeout(redis, error);
    logger.warn('Rate limit zrem failed, the refused request stays counted', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface WindowCheck {
  key: string;
  maxRequests: number;
  windowMs: number;
  /** The expiry of the key, in seconds (unified keeps 10 seconds more than the window; the route limiter does not) */
  ttlSeconds: number;
  /** Injected for tests */
  now?: number;
}

export interface WindowResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  /** Requests in the window, this one included */
  current: number;
}

/**
 * Count this request in its window and decide: allowed while the window holds at most `maxRequests` (this one
 * included). A refused request is removed again, so a client that keeps being refused does not keep its window full.
 * Throws when Redis fails (the caller counts in memory instead).
 */
export async function checkWindow(
  redis: Redis,
  { key, maxRequests, windowMs, ttlSeconds, now = Date.now() }: WindowCheck
): Promise<WindowResult> {
  const member = `${now}-${Math.random().toString(36).slice(2)}`;
  const current = await addToWindow(redis, {
    key,
    now,
    windowMs,
    member,
    ttlSeconds,
  });
  const allowed = current <= maxRequests;
  if (!allowed) {
    await removeRefused(redis, key, member);
  }
  return {
    allowed,
    remaining: Math.max(0, maxRequests - current),
    resetAt: now + windowMs,
    current,
  };
}

const FALLBACK_NAME = 'ceviora_rate_limit_fallback_total';

const FALLBACK_LIMITERS = ['route', 'route_service', 'unified'] as const;
export type FallbackLimiter = (typeof FALLBACK_LIMITERS)[number];

/**
 * `ceviora_rate_limit_fallback_total{limiter}`: the rate-limit checks counted in memory because the Redis check failed
 * (a refused command such as READONLY or OOM, a command that got no reply within the time limit, or Redis unreachable: the client does not queue commands while it is
 * disconnected, so each one fails at once). The first check of a client waits for its first connection attempt
 * (`firstConnection`, up to the command timeout), so a start counts nothing when the first connection is ready within
 * that time; a start while Redis is down, or whose first connection takes longer, still counts. The alert fires only on
 * a sustained fallback. It counts checks, not requests: a login over IPv6 makes two checks (its
 * /64 and its /48). The alert is CevioraRateLimitFallback.
 */
const fallbacks = registeredMetric(
  FALLBACK_NAME,
  () =>
    new Counter<'limiter'>({
      name: FALLBACK_NAME,
      help: 'Rate-limit checks counted in memory because the Redis check failed',
      labelNames: ['limiter'],
      registers: [metricsRegistry],
    })
);
// Every series exists at 0 from the first scrape, so increase() counts the first fallback of a process
for (const limiter of FALLBACK_LIMITERS) fallbacks.inc({ limiter }, 0);

/** One log line per limiter and message in this interval; the lines in between are counted and reported with it */
export const FALLBACK_LOG_INTERVAL_MS = 60_000;
/** The distinct messages remembered at once; past it, one "more kinds" line per limiter and interval stands for them */
export const FALLBACK_LOG_MAX_IDS = 100;

const lastLogged = new Map<string, { at: number; suppressed: number }>();

/** Forget the ids whose interval is over; true when there is room for a new one */
function makeRoom(now: number): boolean {
  if (lastLogged.size < FALLBACK_LOG_MAX_IDS) return true;
  for (const [id, entry] of lastLogged) {
    if (now - entry.at >= FALLBACK_LOG_INTERVAL_MS) lastLogged.delete(id);
  }
  return lastLogged.size < FALLBACK_LOG_MAX_IDS;
}

/** Log once per id and interval: false when this one is suppressed (counted for the next line of the same id) */
function shouldLog(
  id: string,
  now: number
): { log: boolean; suppressed: number } {
  const last = lastLogged.get(id);
  if (last && now - last.at < FALLBACK_LOG_INTERVAL_MS) {
    last.suppressed += 1;
    return { log: false, suppressed: 0 };
  }
  lastLogged.set(id, { at: now, suppressed: 0 });
  return { log: true, suppressed: last?.suppressed ?? 0 };
}

/**
 * Count a fallback to the in-memory limiter, and log it unless the same limiter logged the same message within
 * FALLBACK_LOG_INTERVAL_MS: a Redis that refuses every command would otherwise log one error per request. The total is
 * the counter; the log lines are a sample. Never throws: it runs on the fail-safe path, before the in-memory count.
 */
export function reportFallback(
  limiter: FallbackLimiter,
  error: unknown,
  now: number = Date.now()
): void {
  try {
    fallbacks.inc({ limiter });
    const message = error instanceof Error ? error.message : String(error);
    const id = `${limiter}\u0000${message}`;
    const known = lastLogged.has(id);
    const room = known || makeRoom(now);
    const { log, suppressed } = shouldLog(
      room ? id : `${limiter}\u0000overflow`,
      now
    );
    if (!log) return;
    logger.error('Rate limit Redis check failed, using in-memory limiter', {
      limiter,
      error: room ? message : 'more kinds of Redis errors than are tracked',
      suppressedSinceLastLog: suppressed,
    });
  } catch {
    // Counting or logging failed: the limiter's decision does not depend on it
  }
}

/** For tests: forget which messages were logged */
export function resetFallbackLog(): void {
  lastLogged.clear();
}

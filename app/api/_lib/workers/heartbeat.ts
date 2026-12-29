/**
 * Liveness of the worker process (`worker.ts`), which has no HTTP endpoint for a container healthcheck. The worker
 * touches a file at a fixed interval; the healthcheck (`worker-healthcheck.ts`, bundled as `dist/worker-healthcheck.js`)
 * exits 1 when the file is missing or older than the threshold. A blocked event loop stops the touches, so a hung
 * worker turns unhealthy. It does not prove that BullMQ is connected.
 */
import { closeSync, openSync, utimesSync } from 'node:fs';
import { statSync } from 'node:fs';

export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Four intervals: one missed touch (a slow tick) is tolerated, a stalled loop is not. */
export const HEARTBEAT_MAX_AGE_MS = 60_000;

export function heartbeatPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env['WORKER_HEARTBEAT_FILE']?.trim() || '/tmp/ceviora-worker.heartbeat'
  );
}

/** Pure: a missing file (`mtimeMs` undefined) or one older than `maxAgeMs` is stale. */
export function isHeartbeatFresh(
  mtimeMs: number | undefined,
  now: number,
  maxAgeMs: number = HEARTBEAT_MAX_AGE_MS
): boolean {
  return mtimeMs !== undefined && now - mtimeMs <= maxAgeMs;
}

export function touchHeartbeat(path: string, now: Date = new Date()): void {
  try {
    utimesSync(path, now, now);
  } catch {
    // first touch: the file does not exist yet
    closeSync(openSync(path, 'a'));
    utimesSync(path, now, now);
  }
}

/** Touch now and then every interval. Returns a stop function. A failed touch is swallowed (the check turns stale). */
export function startHeartbeat(
  path: string = heartbeatPath(),
  intervalMs: number = HEARTBEAT_INTERVAL_MS
): () => void {
  const tick = () => {
    try {
      touchHeartbeat(path);
    } catch {
      // the healthcheck reports it
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function readHeartbeatMtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * The worker container's healthcheck: a heartbeat file touched by the worker. Stale (or missing) means exit 1.
 */
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HEARTBEAT_MAX_AGE_MS,
  isHeartbeatFresh,
  readHeartbeatMtime,
  touchHeartbeat,
} from '@/app/api/_lib/workers/heartbeat';

describe('worker heartbeat', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('is fresh up to the threshold, stale beyond it, and a missing file is stale', () => {
    const now = 1_000_000;
    expect(isHeartbeatFresh(now - 1000, now)).toBe(true);
    expect(isHeartbeatFresh(now - HEARTBEAT_MAX_AGE_MS, now)).toBe(true);
    expect(isHeartbeatFresh(now - HEARTBEAT_MAX_AGE_MS - 1, now)).toBe(false);
    expect(isHeartbeatFresh(undefined, now)).toBe(false);
  });

  it('a touched file is fresh; one that stopped being touched turns stale', () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-'));
    const path = join(dir, 'hb');
    expect(isHeartbeatFresh(readHeartbeatMtime(path), Date.now())).toBe(false);
    touchHeartbeat(path);
    expect(isHeartbeatFresh(readHeartbeatMtime(path), Date.now())).toBe(true);
    const old = new Date(Date.now() - 5 * HEARTBEAT_MAX_AGE_MS);
    utimesSync(path, old, old);
    expect(isHeartbeatFresh(readHeartbeatMtime(path), Date.now())).toBe(false);
  });
});

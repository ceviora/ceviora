/**
 * The pool starts a replacement thread at least a second after the last one started (RESPAWN_INTERVAL_MS), measured
 * where the pool counts it: the moment each thread is started. The wall-clock test of the faults file only bounds the
 * wait from below (about 500 ms of it); this one notices a shorter interval, such as 700 ms (CRO-1 of the tracked-1215
 * audit). The real worker starts the threads; the mock only records when.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const starts: number[] = [];

vi.mock('@/lib/worker-thread', async importOriginal => {
  const real = await importOriginal<typeof import('@/lib/worker-thread')>();
  return {
    ...real,
    startIsolatedWorker: (
      ...args: Parameters<typeof real.startIsolatedWorker>
    ) => {
      starts.push(Date.now());
      return real.startIsolatedWorker(...args);
    },
  };
});

const { createPasswordThreadPool } =
  await import('@/app/lib/auth/password-thread-pool');

const pools: { close(): void }[] = [];
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
  starts.splice(0);
});

describe('the respawn interval', () => {
  it('starts each replacement of a failing thread at least 1000 ms after the one before', async () => {
    const pool = createPasswordThreadPool({
      size: 1,
      script: join(__dirname, 'fixtures', 'pw-thread-exit-always.mjs'),
    });
    pools.push(pool);
    for (let i = 0; i < 3; i++)
      await pool.compare('x', 'h').then(
        () => {
          throw new Error('resolved');
        },
        () => undefined
      );
    expect(starts.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(999);
  }, 20_000);
});

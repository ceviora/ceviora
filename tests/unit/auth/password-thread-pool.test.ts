/**
 * The bcrypt worker thread pool (ADR-0027 section 3): hashes agree with the in-process bcryptjs both ways, the event
 * loop keeps turning while comparisons run, and every way a thread can go wrong is an unavailable hasher, never a pass.
 * Real threads, real cost.
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { PASSWORD_HASH_COST } from '@/app/lib/auth/password-cost';
import {
  createPasswordThreadPool,
  type PasswordThreadPool,
} from '@/app/lib/auth/password-thread-pool';
import { PasswordHasherUnavailableError } from '@/app/lib/auth/password-hasher';

const fixture = (name: string) => join(__dirname, 'fixtures', name);
const pools: PasswordThreadPool[] = [];
const make = (options: Parameters<typeof createPasswordThreadPool>[0]) => {
  const pool = createPasswordThreadPool(options);
  pools.push(pool);
  return pool;
};
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
});

async function unavailableCode(promise: Promise<unknown>): Promise<string> {
  try {
    const value = await promise;
    throw new Error(`resolved ${String(value)}`);
  } catch (error) {
    expect(error).toBeInstanceOf(PasswordHasherUnavailableError);
    return (error as PasswordHasherUnavailableError).code;
  }
}

describe('hash compatibility with the in-process bcryptjs', () => {
  it('a hash from the pool verifies in process, and a hash from the process verifies in the pool (cost 12)', async () => {
    const pool = make({ size: 2 });
    const hash = await pool.hash('correct horse battery', PASSWORD_HASH_COST);
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await bcrypt.compare('correct horse battery', hash)).toBe(true);
    expect(await bcrypt.compare('another', hash)).toBe(false);

    const local = await bcrypt.hash('from the process', PASSWORD_HASH_COST);
    expect(await pool.compare('from the process', local)).toBe(true);
    expect(await pool.compare('from the pool', local)).toBe(false);
  }, 30_000);

  it('compares a $2a$ hash made elsewhere, non-ASCII input, and input over 72 bytes like the process does', async () => {
    const pool = make({ size: 1 });
    const legacy = bcrypt.hashSync('legacy', 4).replace(/^\$2b\$/, '$2a$');
    expect(legacy.startsWith('$2a$')).toBe(true);
    expect(await pool.compare('legacy', legacy)).toBe(true);

    const unicode = 'パスワード-ünïcödé-🔐';
    const long = 'x'.repeat(100);
    for (const password of [unicode, long]) {
      const poolHash = await pool.hash(password, 4);
      expect(await bcrypt.compare(password, poolHash)).toBe(true);
      const localHash = await bcrypt.hash(password, 4);
      expect(await pool.compare(password, localHash)).toBe(true);
      expect(await pool.compare(`${password}!`, localHash)).toBe(
        await bcrypt.compare(`${password}!`, localHash)
      );
    }
    // beyond 72 bytes bcrypt ignores the rest, in the pool as in the process
    const hash = await pool.hash(long, 4);
    expect(await pool.compare(`${long}y`, hash)).toBe(
      await bcrypt.compare(`${long}y`, hash)
    );
  });

  it('bcrypt throwing in the thread is a plain Error (the login answers 401), not an unavailable hasher; a malformed hash is false', async () => {
    const pool = make({ size: 1 });
    expect(await pool.compare('x', 'not-a-hash')).toBe(false);
    const error = await pool.compare('x', 5 as unknown as string).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PasswordHasherUnavailableError);
    // the thread is still there
    expect(await pool.compare('x', 'not-a-hash')).toBe(false);
  });

  it('selfTest passes on a healthy pool', async () => {
    const pool = make({ size: 3 });
    await expect(pool.selfTest()).resolves.toBeUndefined();
  });
});

describe('the event loop', () => {
  it('keeps turning while 8 comparisons run in the pool, and does not in the process', async () => {
    const hash = bcrypt.hashSync('timing', PASSWORD_HASH_COST);
    const pool = make({ size: 2 });
    await pool.compare('warm', hash); // threads loaded

    const measure = async (run: () => Promise<unknown>) => {
      const histogram = monitorEventLoopDelay({ resolution: 10 });
      histogram.enable();
      await run();
      histogram.disable();
      return histogram.max / 1e6;
    };
    const eight = (compare: () => Promise<boolean>) =>
      Promise.all(Array.from({ length: 8 }, compare));

    const poolMax = await measure(() =>
      eight(() => pool.compare('timing', hash))
    );
    const processMax = await measure(() =>
      eight(() => bcrypt.compare('timing', hash))
    );
    expect(poolMax).toBeLessThan(100);
    // One bcryptjs turn of the process blocks the loop for about 100 ms (measured 108 ms here; the ADR's 0.8 s is the
    // wait of the last of 8 turns added up, which the maximum of one turn does not show), so the control is the
    // contrast with the pool, not an absolute figure
    expect(processMax).toBeGreaterThan(50);
    expect(processMax).toBeGreaterThan(3 * poolMax);
  }, 60_000);
});

describe('fail-closed', () => {
  const marker = () => join(mkdtempSync(join(tmpdir(), 'pwpool-')), 'm');

  for (const kind of ['exit', 'string-true', 'one', 'wrong-id', 'malformed']) {
    it(`a thread that answers "${kind}" refuses the job as unavailable, and the next job is served`, async () => {
      const pool = make({ size: 1, script: fixture('pw-thread-flaky.mjs') });
      const path = marker();
      try {
        const code = await unavailableCode(
          pool.compare(`${kind}|${path}`, 'h')
        );
        expect(['thread-failed', 'bad-message']).toContain(code);
        // the thread was replaced (at most once a second); the next job gets a plain answer
        expect(await pool.compare(`${kind}|${path}`, 'h')).toBe(false);
      } finally {
        rmSync(join(path, '..'), { recursive: true, force: true });
      }
    }, 15_000);
  }

  it('a thread that never answers is ended at execTimeoutMs; the job is unavailable (timeout) and the next one is served', async () => {
    const pool = make({
      size: 1,
      execTimeoutMs: 2000,
      script: fixture('pw-thread-flaky.mjs'),
    });
    const path = marker();
    try {
      const started = Date.now();
      expect(await unavailableCode(pool.compare(`silent|${path}`, 'h'))).toBe(
        'timeout'
      );
      expect(Date.now() - started).toBeLessThan(4500);
      expect(await pool.compare(`silent|${path}`, 'h')).toBe(false);
    } finally {
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  }, 15_000);

  it('a full queue refuses at once; the jobs that were queued are still served', async () => {
    const pool = make({ size: 1, maxQueue: 2 });
    const hash = bcrypt.hashSync('q', 4);
    const jobs = [1, 2, 3].map(() => pool.compare('q', hash)); // 1 runs, 2 wait
    const refusedAt = Date.now();
    const refused = await unavailableCode(pool.compare('q', hash));
    expect(refused).toBe('queue-full');
    expect(Date.now() - refusedAt).toBeLessThan(50);
    expect(await Promise.all(jobs)).toEqual([true, true, true]);
    expect(await pool.compare('q', hash)).toBe(true);
  });

  it('close() refuses the running and the queued jobs, and every later job', async () => {
    const pool = make({ size: 1, script: fixture('pw-thread-flaky.mjs') });
    const running = pool.compare(
      `silent|${join(tmpdir(), 'pwpool-never')}`,
      'h'
    );
    const queued = pool.compare('x', 'h');
    pool.close();
    expect(await unavailableCode(running)).toBe('closed');
    expect(await unavailableCode(queued)).toBe('closed');
    expect(await unavailableCode(pool.compare('x', 'h'))).toBe('closed');
    expect(await unavailableCode(pool.hash('x', 4))).toBe('closed');
  });

  it('the thread has an empty environment', async () => {
    process.env['PW_POOL_TEST_SECRET'] = 'x';
    try {
      const pool = make({ size: 1, script: fixture('pw-thread-env.mjs') });
      expect(await pool.compare('x', 'h')).toBe(true);
    } finally {
      delete process.env['PW_POOL_TEST_SECRET'];
    }
  });

  it('refuses a hash cost outside 4 to 31 without asking a thread', async () => {
    const pool = make({ size: 1 });
    await expect(pool.hash('x', 3)).rejects.toThrow();
    await expect(pool.hash('x', 32)).rejects.toThrow();
  });
});

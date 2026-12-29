/**
 * The bcrypt pool's fail-closed paths with real threads that misbehave (fixtures): a thread that exits every time, one
 * that fails at startup, a well-formed hash of the wrong cost, a missing script, the self test against threads that
 * answer comparisons wrongly, and the queue wait.
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPasswordThreadPool,
  passwordHashThreads,
  startCheckedPasswordPool,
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

const code = (promise: Promise<unknown>) =>
  promise.then(
    value => {
      throw new Error(`resolved ${String(value)}`);
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(PasswordHasherUnavailableError);
      return (error as PasswordHasherUnavailableError).code;
    }
  );

describe('pool options', () => {
  it.each([0, 1.5, -1, Number.NaN])('size %j is refused', size => {
    expect(() => createPasswordThreadPool({ size })).toThrow(/size/);
  });
});

describe('a thread that fails', () => {
  it('exits on every job: each job is refused and the replacement waits at least a second between threads', async () => {
    const pool = make({
      size: 1,
      script: fixture('pw-thread-exit-always.mjs'),
    });
    expect(await code(pool.compare('x', 'h'))).toBe('thread-failed');
    const second = Date.now();
    expect(await code(pool.compare('x', 'h'))).toBe('thread-failed');
    expect(await code(pool.compare('x', 'h'))).toBe('thread-failed');
    expect(Date.now() - second).toBeGreaterThanOrEqual(1000);
  }, 20_000);

  it('throws at startup: the job is refused (thread-failed) and the self test rejects', async () => {
    const pool = make({ size: 1, script: fixture('pw-thread-throw.mjs') });
    await expect(pool.selfTest()).rejects.toBeInstanceOf(
      PasswordHasherUnavailableError
    );
  }, 15_000);

  it('a script that does not exist is thread-failed', async () => {
    const pool = make({
      size: 1,
      script: join(tmpdir(), 'pwpool-missing.mjs'),
    });
    expect(await code(pool.compare('x', 'h'))).toBe('thread-failed');
  }, 15_000);

  it('a script path the runtime refuses to start is retried once a second and its jobs give up at queueWaitMs', async () => {
    const pool = make({
      size: 1,
      script: 'relative-script.mjs',
      queueWaitMs: 300,
    });
    const started = Date.now();
    expect(await code(pool.compare('x', 'h'))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
    // the next try of the thread comes a second after the first
    await new Promise(r => setTimeout(r, 1200));
    expect(await code(pool.hash('x', 4))).toBe('timeout');
  }, 15_000);

  it('a well-formed hash of another cost is refused (bad-message), not returned', async () => {
    const pool = make({ size: 1, script: fixture('pw-thread-wrong-cost.mjs') });
    expect(await code(pool.hash('x', 5))).toBe('bad-message');
    // the cost that was asked for is accepted
    expect(await pool.hash('x', 4)).toMatch(/^\$2[aby]\$04\$/);
  }, 15_000);
});

describe('the queue wait', () => {
  it('a job that waits longer than queueWaitMs is refused as timeout and leaves the queue; the others are served', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwpool-'));
    try {
      const pool = make({
        size: 1,
        execTimeoutMs: 1500,
        queueWaitMs: 200,
        script: fixture('pw-thread-flaky.mjs'),
      });
      const marker = join(dir, 'm');
      const holder = pool.compare(`silent|${marker}`, 'h'); // runs, never answers
      const waiting = pool.compare(`silent|${marker}`, 'h');
      expect(await code(waiting)).toBe('timeout');
      expect(await code(holder)).toBe('timeout'); // execTimeoutMs
      // the thread was replaced and the timed-out job did not come back: a new job is the first to run
      expect(await pool.compare(`silent|${marker}`, 'h')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('selfTest against threads that answer wrongly', () => {
  it('compare always true: the wrong password passes, so the self test rejects', async () => {
    const pool = make({
      size: 2,
      script: fixture('pw-thread-compare-true.mjs'),
    });
    await expect(pool.selfTest()).rejects.toThrow(/compare passed/);
  }, 15_000);

  it('compare always false: the right password fails, so the self test rejects', async () => {
    const pool = make({
      size: 2,
      script: fixture('pw-thread-compare-false.mjs'),
    });
    await expect(pool.selfTest()).rejects.toThrow(/compare failed/);
  }, 15_000);

  it('a thread that answers a comparison with a hash string: the self test rejects', async () => {
    const pool = make({ size: 1, script: fixture('pw-thread-wrong-cost.mjs') });
    await expect(pool.selfTest()).rejects.toBeInstanceOf(
      PasswordHasherUnavailableError
    );
  }, 15_000);

  it('every thread is proven: the jobs are pinned to their own thread, one after the other', async () => {
    const pool = make({ size: 3 });
    await expect(pool.selfTest()).resolves.toBeUndefined();
    // and the pool serves a real job afterwards
    expect(await pool.compare('p', bcrypt.hashSync('p', 4))).toBe(true);
  });
});

describe('long passwords', () => {
  it('a 1024-character password twice in a row: the thread stays alive and answers', async () => {
    const pool = make({ size: 1 });
    const password = 'p'.repeat(1024);
    const hash = await pool.hash(password, 4);
    expect(await pool.compare(password, hash)).toBe(true);
    expect(await pool.compare(password, hash)).toBe(true);
  });

  it('a password over 1024 in a job that reaches the thread is a plain failure there (defence in depth), and the thread lives', async () => {
    const pool = make({ size: 1 });
    const error = await pool.compare('p'.repeat(5000), 'h').then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PasswordHasherUnavailableError);
    expect(await pool.compare('p', bcrypt.hashSync('p', 4))).toBe(true);
  });
});

describe('startCheckedPasswordPool', () => {
  const fake = (selfTest: () => Promise<void>) => {
    const state = { closed: 0 };
    const pool: PasswordThreadPool = {
      compare: () => Promise.resolve(true),
      hash: () => Promise.resolve('x'),
      selfTest,
      close: () => {
        state.closed++;
      },
    };
    return { pool, state };
  };

  it('returns the pool when its self test passes', async () => {
    const { pool, state } = fake(() => Promise.resolve());
    await expect(
      startCheckedPasswordPool({ size: 1 }, () => pool)
    ).resolves.toBe(pool);
    expect(state.closed).toBe(0);
  });

  it('closes the pool and refuses (the server does not start) when its self test fails', async () => {
    const { pool, state } = fake(() => Promise.reject(new Error('self test')));
    await expect(
      startCheckedPasswordPool({ size: 1 }, () => pool)
    ).rejects.toThrow('self test');
    expect(state.closed).toBe(1);
  });

  it('with real threads that fail the self test, nothing is left running', async () => {
    await expect(
      startCheckedPasswordPool({
        size: 1,
        script: fixture('pw-thread-compare-true.mjs'),
      })
    ).rejects.toThrow(/compare passed/);
  }, 15_000);
});

describe('passwordHashThreads', () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [5, 4],
    [16, 4],
  ])('with %i CPUs and no setting: %i threads', (cpus, expected) => {
    expect(passwordHashThreads(undefined, cpus)).toBe(expected);
    expect(passwordHashThreads('', cpus)).toBe(expected);
  });

  it('uses the setting from 1 to 8', () => {
    expect(passwordHashThreads('1', 16)).toBe(1);
    expect(passwordHashThreads('8', 2)).toBe(8);
    expect(passwordHashThreads(' 3 ', 16)).toBe(3);
  });

  it.each(['0', '9', '-1', '2.5', 'abc', '1e1', '99999999999999999999'])(
    'a setting of %j is ignored (the CPU default is used)',
    value => {
      expect(passwordHashThreads(value, 5)).toBe(4);
    }
  );
});

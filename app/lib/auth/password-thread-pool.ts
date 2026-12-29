/**
 * The worker threads that run bcrypt for the login and the password change, away from the event loop (ADR-0027 section
 * 3). server.ts creates one pool at startup, checks it (`startCheckedPasswordPool`) and registers it with
 * password-hasher.ts.
 *
 * - The threads start when the pool is created. Jobs wait in a FIFO queue; over `maxQueue` a job is refused at once,
 *   and a job that waits longer than `queueWaitMs` is refused too.
 * - A thread that takes longer than `execTimeoutMs`, crashes, exits, answers with another job's id or sends a message
 *   of the wrong shape is dropped and replaced (a slot is recreated at most once a second). The job it held is
 *   refused as unavailable. Nothing the thread sends is believed beyond its shape: a comparison result must be exactly
 *   `true` or `false`, a hash must be a bcrypt string of the cost asked for.
 * - bcrypt itself throwing inside the thread (a malformed hash) is a plain Error, as when bcrypt ran in the process
 *   (the login answers 401), not an unavailable hasher.
 * - The thread gets no environment, and a heap limit.
 *
 * Not `runInThread` (github-app/isolated-thread.ts): that one starts a thread per job, which would pay the start of
 * the thread and bcryptjs for every login.
 */
import { randomBytes } from 'node:crypto';
import type { Worker } from 'node:worker_threads';
import { intEnv } from '../../../lib/config/int-env';
import {
  findThreadScript,
  retireWorker,
  startIsolatedWorker,
} from '../../../lib/worker-thread';
import {
  PasswordHasherUnavailableError,
  type PasswordHasherImpl,
  type PasswordHasherUnavailableCode,
} from './password-hasher';

const RESPAWN_INTERVAL_MS = 1000;
const BCRYPT_FORMAT = /^\$2[aby]\$(\d\d)\$[./A-Za-z0-9]{53}$/;

export interface PasswordThreadPoolOptions {
  /** Number of threads. */
  size: number;
  /** A job that runs longer ends its thread (default 5000). */
  execTimeoutMs?: number;
  /** Jobs that may wait for a free thread (default 64). */
  maxQueue?: number;
  /** A job that waits for a thread longer than this is refused (default 10000). */
  queueWaitMs?: number;
  /** The thread script; by default `password-hash-thread.js` next to the bundle, or the `.mjs` source. */
  script?: string;
}

export interface PasswordThreadPool extends PasswordHasherImpl {
  /** On every thread: hash a random string at cost 4, compare it right and wrong; rejects when anything is off. */
  selfTest(): Promise<void>;
  close(): void;
}

/**
 * The number of threads: `PASSWORD_HASH_THREADS` (1 to 8) when it is a usable whole number, otherwise one fewer than
 * the CPUs, from 1 to 4. A pure function (the environment value and the CPU count are given).
 */
export function passwordHashThreads(
  envValue: string | undefined,
  cpus: number
): number {
  return intEnv(
    {
      name: 'PASSWORD_HASH_THREADS',
      min: 1,
      max: 8,
      fallback: Math.min(4, Math.max(1, cpus - 1)),
    },
    { PASSWORD_HASH_THREADS: envValue }
  );
}

type Request =
  | { op: 'compare'; password: string; hash: string }
  | { op: 'hash'; password: string; cost: number };

interface Job {
  id: number;
  request: Request;
  /** Runs on this slot only (the self test proves every thread). */
  pin: Slot | null;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout | null;
}

interface Slot {
  worker: Worker | null;
  job: Job | null;
  lastSpawn: number;
  respawn: NodeJS.Timeout | null;
}

function defaultScript(): string {
  const path = findThreadScript(__dirname, [
    'password-hash-thread.js',
    'password-hash-thread.mjs',
  ]);
  if (!path) throw new Error('password hash thread script not found');
  return path;
}

export function createPasswordThreadPool(
  options: PasswordThreadPoolOptions
): PasswordThreadPool {
  const {
    size,
    execTimeoutMs = 5000,
    maxQueue = 64,
    queueWaitMs = 10_000,
    script = defaultScript(),
  } = options;
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(
      'password thread pool: size must be a whole number of 1 or more'
    );
  }
  const slots: Slot[] = Array.from({ length: size }, () => ({
    worker: null,
    job: null,
    lastSpawn: 0,
    respawn: null,
  }));
  const queue: Job[] = [];
  let nextId = 1;
  let closed = false;

  const unavailable = (code: PasswordHasherUnavailableCode) =>
    new PasswordHasherUnavailableError(code);

  function spawn(slot: Slot): void {
    slot.respawn = null;
    if (closed || slot.worker) return;
    slot.lastSpawn = Date.now();
    let worker: Worker;
    try {
      worker = startIsolatedWorker(script, { heapMb: 64, youngHeapMb: 16 });
    } catch {
      scheduleRespawn(slot);
      return;
    }
    slot.worker = worker;
    worker.on('message', (message: unknown) =>
      onMessage(slot, worker, message)
    );
    worker.on('messageerror', () => drop(slot, worker, 'bad-message'));
    worker.on('error', () => drop(slot, worker, 'thread-failed'));
    worker.on('exit', () => drop(slot, worker, 'thread-failed'));
    dispatch();
  }

  function scheduleRespawn(slot: Slot): void {
    if (closed || slot.respawn) return;
    const wait = Math.max(0, slot.lastSpawn + RESPAWN_INTERVAL_MS - Date.now());
    slot.respawn = setTimeout(() => spawn(slot), wait);
  }

  function settle(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
  }

  // Ends the thread of the slot (when it is still the one that spoke), refuses its job and plans a new thread
  function drop(
    slot: Slot,
    worker: Worker,
    code: PasswordHasherUnavailableCode
  ): void {
    if (slot.worker !== worker) return;
    slot.worker = null;
    retireWorker(worker);
    const job = slot.job;
    slot.job = null;
    if (job) {
      settle(job);
      job.reject(unavailable(code));
    }
    scheduleRespawn(slot);
  }

  function start(slot: Slot, worker: Worker, job: Job): void {
    settle(job);
    slot.job = job;
    job.timer = setTimeout(() => drop(slot, worker, 'timeout'), execTimeoutMs);
    try {
      worker.postMessage({ id: job.id, ...job.request });
    } catch {
      drop(slot, worker, 'thread-failed');
    }
  }

  // Each idle thread takes the first job that may run on it (a job pinned to another thread is skipped)
  function dispatch(): void {
    for (const slot of slots) {
      if (!slot.worker || slot.job) continue;
      const at = queue.findIndex(j => !j.pin || j.pin === slot);
      if (at < 0) continue;
      start(slot, slot.worker, queue.splice(at, 1)[0]!);
    }
  }

  function onMessage(slot: Slot, worker: Worker, message: unknown): void {
    if (slot.worker !== worker) return;
    const job = slot.job;
    const reply = message as {
      id?: unknown;
      ok?: unknown;
      result?: unknown;
    } | null;
    if (
      !job ||
      typeof reply !== 'object' ||
      reply === null ||
      reply.id !== job.id
    ) {
      drop(slot, worker, 'bad-message');
      return;
    }
    if (reply.ok === false) {
      slot.job = null;
      settle(job);
      job.reject(new Error('password hash failed'));
      dispatch();
      return;
    }
    if (reply.ok !== true || !accepts(job.request, reply.result)) {
      drop(slot, worker, 'bad-message');
      return;
    }
    slot.job = null;
    settle(job);
    job.resolve(reply.result);
    dispatch();
  }

  function accepts(request: Request, result: unknown): boolean {
    if (request.op === 'compare') return result === true || result === false;
    if (typeof result !== 'string') return false;
    const match = BCRYPT_FORMAT.exec(result);
    return match !== null && match[1] === String(request.cost).padStart(2, '0');
  }

  function submit<T>(request: Request, pin: Slot | null = null): Promise<T> {
    if (closed) return Promise.reject(unavailable('closed'));
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        id: nextId++,
        request,
        pin,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
      };
      if (
        !pin &&
        queue.length >= maxQueue &&
        !slots.some(s => s.worker && !s.job)
      ) {
        reject(unavailable('queue-full'));
        return;
      }
      // A job that waits for a thread (all busy, or a thread being replaced) does not wait forever
      job.timer = setTimeout(() => {
        const at = queue.indexOf(job);
        /* v8 ignore next -- a dispatched job has cleared this timer; the guard is for a future change */
        if (at >= 0) queue.splice(at, 1);
        reject(unavailable('timeout'));
      }, queueWaitMs);
      queue.push(job);
      dispatch();
    });
  }

  const pool: PasswordThreadPool = {
    compare: (password, hash) =>
      submit<boolean>({ op: 'compare', password, hash }),
    hash: (password, cost) => {
      if (!Number.isInteger(cost) || cost < 4 || cost > 31) {
        return Promise.reject(new Error('password hash cost out of range'));
      }
      return submit<string>({ op: 'hash', password, cost });
    },
    async selfTest() {
      // one after the other on each thread, and the threads side by side
      await Promise.all(
        slots.map(async slot => {
          const password = randomBytes(16).toString('base64');
          const other = randomBytes(16).toString('base64');
          const hash = await submit<string>(
            { op: 'hash', password, cost: 4 },
            slot
          );
          const right = await submit<boolean>(
            { op: 'compare', password, hash },
            slot
          );
          if (right !== true) {
            throw new Error('password thread pool self test: compare failed');
          }
          const wrong = await submit<boolean>(
            { op: 'compare', password: other, hash },
            slot
          );
          if (wrong !== false) {
            throw new Error('password thread pool self test: compare passed');
          }
        })
      );
    },
    close() {
      closed = true;
      for (const slot of slots) {
        if (slot.respawn) clearTimeout(slot.respawn);
        slot.respawn = null;
        const worker = slot.worker;
        slot.worker = null;
        if (worker) retireWorker(worker);
        const job = slot.job;
        slot.job = null;
        if (job) {
          settle(job);
          job.reject(unavailable('closed'));
        }
      }
      for (const job of queue.splice(0)) {
        settle(job);
        job.reject(unavailable('closed'));
      }
    },
  };

  for (const slot of slots) spawn(slot);
  return pool;
}

/**
 * Makes a pool and proves it (`selfTest` on every thread). A pool that fails is closed and the error goes on: the
 * caller (server.ts) refuses to start. `create` is the pool factory (given so that a test can hand in a failing one).
 */
export async function startCheckedPasswordPool(
  options: PasswordThreadPoolOptions,
  create: (
    options: PasswordThreadPoolOptions
  ) => PasswordThreadPool = createPasswordThreadPool
): Promise<PasswordThreadPool> {
  const pool = create(options);
  try {
    await pool.selfTest();
  } catch (error) {
    pool.close();
    throw error;
  }
  return pool;
}

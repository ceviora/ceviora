/**
 * The thread that runs a parser of untrusted text away from the worker's event loop (ADR-0026 section 6, SEC-1), shared
 * by the lockfile parse and the workflow check (ADR-0028 section 2). The thread has a time limit and a heap limit, gets
 * no environment, and is terminated when it ends one way or another; the worker process is never affected.
 *
 * The caller checks the message itself (the thread is not trusted to send the right shape).
 */
import { findThreadScript, startIsolatedWorker } from '@/lib/worker-thread';

export const THREAD_YOUNG_HEAP_MB = 32;

export type ThreadEnd =
  | { kind: 'message'; message: unknown }
  /** Took longer than the limit (not the input's doing as such: a heavy input, or a loaded machine). */
  | { kind: 'timeout' }
  /** Ran out of heap: the input's doing. */
  | { kind: 'heap' }
  /** Threw, or exited without a message: `detail` is a code, never a message. */
  | { kind: 'thread-failed'; detail?: string };

export interface ThreadOptions {
  timeoutMs: number;
  heapMb: number;
  /** Aborting ends the thread and rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * A thread's script: `<entry>.js` next to the bundle (`pnpm build:server` builds it), or the `.mjs` source next to this
 * file (tsx, tests).
 */
export function threadScript(entry: string, source: string): string {
  const path = findThreadScript(__dirname, [`${entry}.js`, source]);
  if (!path) throw new Error(`thread script not found: ${entry}`);
  return path;
}

export function runInThread(
  script: string,
  workerData: unknown,
  options: ThreadOptions
): Promise<ThreadEnd> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = startIsolatedWorker(script, {
      workerData,
      heapMb: options.heapMb,
      youngHeapMb: THREAD_YOUNG_HEAP_MB,
    });
    const end = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate().catch(() => undefined);
    };
    const done = (result: ThreadEnd) => {
      if (settled) return;
      end();
      resolve(result);
    };
    const onAbort = () => {
      if (settled) return;
      end();
      reject(signal?.reason);
    };
    const timer = setTimeout(
      () => done({ kind: 'timeout' }),
      options.timeoutMs
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (message: unknown) =>
      done({ kind: 'message', message })
    );
    // A throw in the thread is an `error` event here; running out of heap has its own code and is the input's doing
    worker.once('error', (error: Error & { code?: string }) =>
      done(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? { kind: 'heap' }
          : { kind: 'thread-failed', detail: error.code }
      )
    );
    worker.once('exit', code =>
      done({ kind: 'thread-failed', detail: `exit-${code}` })
    );
  });
}

/**
 * What the worker threads of the server share (the isolated parsers of the GitHub App sync and the bcrypt pool): where
 * a thread's script is, and the options every such thread is started with (no environment, a heap limit).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

/**
 * The first of `names` that exists in `dir` (the bundle's directory: `__dirname` of the caller), as a path; null when
 * none does. `pnpm build:server` builds `<entry>.js` next to the bundle; tsx and the tests use the `.mjs` source.
 */
export function findThreadScript(
  dir: string,
  names: readonly string[]
): string | null {
  for (const name of names) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  return null;
}

export interface WorkerThreadOptions {
  heapMb: number;
  youngHeapMb: number;
  workerData?: unknown;
}

/** Starts a thread with an empty environment and the heap limits (the process is never affected by its heap). */
export function startIsolatedWorker(
  script: string,
  options: WorkerThreadOptions
): Worker {
  return new Worker(script, {
    workerData: options.workerData,
    resourceLimits: {
      maxOldGenerationSizeMb: options.heapMb,
      maxYoungGenerationSizeMb: options.youngHeapMb,
      stackSizeMb: 4,
    },
    // Nothing of the process's environment is needed (or wanted) in the thread
    env: {},
  });
}

/** Ends a thread that is no longer wanted: its events are ignored from now on. */
export function retireWorker(worker: Worker): void {
  worker.removeAllListeners();
  worker.on('error', () => undefined);
  void worker.terminate().catch(() => undefined);
}

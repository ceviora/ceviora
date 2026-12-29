/**
 * The helper that the isolated parsers and the bcrypt pool share: where a thread's script is, and the options every
 * such thread is started with.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findThreadScript,
  retireWorker,
  startIsolatedWorker,
} from '@/lib/worker-thread';

describe('findThreadScript', () => {
  it('takes the first name that exists, in the order given, and null when none does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-'));
    try {
      writeFileSync(join(dir, 'a.mjs'), '');
      writeFileSync(join(dir, 'a.js'), '');
      expect(findThreadScript(dir, ['a.js', 'a.mjs'])).toBe(join(dir, 'a.js'));
      expect(findThreadScript(dir, ['b.js', 'a.mjs'])).toBe(join(dir, 'a.mjs'));
      expect(findThreadScript(dir, ['b.js', 'b.mjs'])).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('startIsolatedWorker', () => {
  it('starts a thread with an empty environment and workerData', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-'));
    try {
      const script = join(dir, 't.mjs');
      writeFileSync(
        script,
        "import { parentPort, workerData } from 'node:worker_threads';\n" +
          'parentPort.postMessage({ env: Object.keys(process.env).length, data: workerData });\n'
      );
      process.env['WT_SECRET'] = 'x';
      const worker = startIsolatedWorker(script, {
        heapMb: 64,
        youngHeapMb: 16,
        workerData: { n: 1 },
      });
      const message = await new Promise(resolve =>
        worker.once('message', resolve)
      );
      expect(message).toEqual({ env: 0, data: { n: 1 } });
      retireWorker(worker);
    } finally {
      delete process.env['WT_SECRET'];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('retireWorker', () => {
  it('ignores an error event of a live thread that was retired', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-'));
    try {
      const script = join(dir, 'idle.mjs');
      writeFileSync(script, 'setInterval(() => {}, 1000);\n');
      const worker = startIsolatedWorker(script, {
        heapMb: 64,
        youngHeapMb: 16,
      });
      retireWorker(worker);
      expect(() => worker.emit('error', new Error('late'))).not.toThrow();
      expect(worker.listenerCount('error')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a terminate() that rejects is not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const handlers: Array<() => void> = [];
      const stub = {
        removeAllListeners: () => undefined,
        on: (_event: string, handler: () => void) => handlers.push(handler),
        terminate: () => Promise.reject(new Error('terminate failed')),
      };
      retireWorker(stub as unknown as Parameters<typeof retireWorker>[0]);
      handlers.forEach(handler => handler()); // the no-op error handler
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });
});

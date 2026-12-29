/**
 * The self test proves every thread: on each thread, in order, a hash then a right and a wrong comparison, and no
 * thread is sent another thread's job. Scripted threads (a fake Worker) answer for themselves, the second one slower,
 * so a self test that ignores the pin (or looks at thread 0 only) shows up in who received what.
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Sent = {
  id: number;
  op: 'hash' | 'compare';
  password: string;
  hash?: string;
};
const HASH = `$2b$04$${'a'.repeat(53)}`;
const fakes = vi.hoisted(() => ({
  instances: [] as Array<{ sent: Sent[] }>,
  // the delay of every answer of each instance: the second thread is slower
  delays: [1, 15] as number[],
  // what instance `index` says to a comparison, given whether the password is the one it hashed
  compareAnswer: (_index: number, right: boolean): boolean => right,
}));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWorker extends EventEmitter {
    index = fakes.instances.length;
    sent: Sent[] = [];
    made = new Set<string>();
    constructor() {
      super();
      fakes.instances.push(this as never);
    }
    postMessage(message: Sent) {
      this.sent.push(message);
      setTimeout(() => {
        if (message.op === 'hash') {
          this.made.add(message.password);
          this.emit('message', { id: message.id, ok: true, result: HASH });
        } else {
          this.emit('message', {
            id: message.id,
            ok: true,
            result: fakes.compareAnswer(
              this.index,
              this.made.has(message.password)
            ),
          });
        }
      }, fakes.delays[this.index] ?? 1);
    }
    terminate() {
      return Promise.resolve(0);
    }
  }
  return { Worker: FakeWorker };
});

import { createPasswordThreadPool } from '@/app/lib/auth/password-thread-pool';

beforeEach(() => {
  fakes.instances.length = 0;
  fakes.compareAnswer = (_index, right) => right;
});

describe('selfTest with two threads', () => {
  it('sends each thread exactly its own hash, right comparison and wrong comparison, and passes', async () => {
    const pool = createPasswordThreadPool({ size: 2, script: '/fake/t.mjs' });
    await expect(pool.selfTest()).resolves.toBeUndefined();
    expect(fakes.instances).toHaveLength(2);
    for (const instance of fakes.instances) {
      expect(instance.sent.map(m => m.op)).toEqual([
        'hash',
        'compare',
        'compare',
      ]);
      expect(instance.sent[1]!.hash).toBe(HASH);
      expect(instance.sent[1]!.password).toBe(instance.sent[0]!.password);
      expect(instance.sent[2]!.password).not.toBe(instance.sent[0]!.password);
    }
    const ids = fakes.instances.map(i => new Set(i.sent.map(m => m.id)));
    expect(ids[0]!.size + ids[1]!.size).toBe(6);
    for (const id of ids[0]!) expect(ids[1]!.has(id)).toBe(false);
    pool.close();
  });

  it('rejects when only the second thread answers every comparison with true', async () => {
    fakes.compareAnswer = (index, right) => (index === 1 ? true : right);
    const pool = createPasswordThreadPool({ size: 2, script: '/fake/t.mjs' });
    await expect(pool.selfTest()).rejects.toThrow(/compare passed/);
    pool.close();
  });

  it('rejects when only the second thread answers every comparison with false', async () => {
    fakes.compareAnswer = (index, right) => (index === 1 ? false : right);
    const pool = createPasswordThreadPool({ size: 2, script: '/fake/t.mjs' });
    await expect(pool.selfTest()).rejects.toThrow(/compare failed/);
    pool.close();
  });
});

/**
 * The bcrypt pool against a scripted thread (a fake Worker): the events a real thread does not produce on demand
 * (`messageerror`, a throw from `postMessage`, a message when no job is out) are an unavailable hasher too.
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  instances: [] as Array<
    import('node:events').EventEmitter & {
      postMessage: (m: unknown) => void;
      terminate: () => Promise<number>;
      sent: unknown[];
      failPost: boolean;
    }
  >,
}));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeWorker extends Emitter {
    sent: unknown[] = [];
    failPost = false;
    constructor() {
      super();
      fakes.instances.push(this as never);
    }
    postMessage(message: unknown) {
      if (this.failPost) throw new Error('post failed');
      this.sent.push(message);
    }
    terminate() {
      return Promise.resolve(0);
    }
  }
  return { Worker: FakeWorker };
});

import {
  createPasswordThreadPool,
  type PasswordThreadPool,
} from '@/app/lib/auth/password-thread-pool';
import { PasswordHasherUnavailableError } from '@/app/lib/auth/password-hasher';

let pool: PasswordThreadPool;
beforeEach(() => {
  fakes.instances.length = 0;
  pool = createPasswordThreadPool({ size: 1, script: '/fake/thread.mjs' });
});
afterEach(() => pool.close());

const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (e: unknown) =>
      e instanceof PasswordHasherUnavailableError ? e.code : 'other'
  );

describe('events of a thread', () => {
  it('messageerror refuses the job as bad-message', async () => {
    const job = pool.compare('a', 'b');
    fakes.instances[0]!.emit('messageerror', new Error('x'));
    expect(await reason(job)).toBe('bad-message');
  });

  it('a throw from postMessage refuses the job as thread-failed', async () => {
    fakes.instances[0]!.failPost = true;
    expect(await reason(pool.compare('a', 'b'))).toBe('thread-failed');
  });

  it('a message while no job is out drops the thread: the next job waits for the replacement and gives up', async () => {
    const small = createPasswordThreadPool({
      size: 1,
      script: '/fake/thread.mjs',
      queueWaitMs: 100,
    });
    fakes.instances.at(-1)!.emit('message', 'junk');
    expect(await reason(small.compare('a', 'b'))).toBe('timeout');
    small.close();
  });

  it('a message of the right id with ok:true and a result of the wrong type is bad-message', async () => {
    const job = pool.compare('a', 'b');
    const id = (fakes.instances[0]!.sent[0] as { id: number }).id;
    fakes.instances[0]!.emit('message', { id, ok: true, result: 'true' });
    expect(await reason(job)).toBe('bad-message');
  });

  it('a message with ok neither true nor false is bad-message', async () => {
    const job = pool.compare('a', 'b');
    const id = (fakes.instances[0]!.sent[0] as { id: number }).id;
    fakes.instances[0]!.emit('message', { id, ok: 'yes', result: true });
    expect(await reason(job)).toBe('bad-message');
  });

  it('an answer of the right id and shape resolves; an event of a dropped thread is ignored', async () => {
    const job = pool.compare('a', 'b');
    const first = fakes.instances[0]!;
    const id = (first.sent[0] as { id: number }).id;
    first.emit('message', { id, ok: true, result: true });
    expect(await job).toBe(true);
    expect(first.listenerCount('message')).toBe(1);
  });
});

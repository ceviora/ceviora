// @vitest-environment node
// What worker.ts gives to shutDownOnSignal: it waits for the workers and then for each job, and a start that is still
// going on starts nothing more. What would connect is a mock or is off: no .env is read, and every opt-in switch is empty.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShutdownOptions } from '@/app/lib/shutdown';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  /** A promise that the test ends. */
  const gate = () => {
    let open = () => undefined as void;
    const promise = new Promise<void>(resolve => {
      open = () => resolve();
    });
    return { promise, open };
  };
  const state = {
    options: null as unknown,
    stopCrawler: async () => undefined as void,
    startNotify: async () => undefined as void,
    stopNotify: async () => undefined as void,
  };
  return { calls, gate, state };
});

vi.mock('@/lib/load-env', () => ({}));
vi.mock('dotenv', () => ({
  config: () => ({}),
  default: { config: () => ({}) },
}));
vi.mock('@/app/lib/monitoring/globalLogger', () => ({}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { $disconnect: async () => void h.calls.push('disconnect') },
}));
vi.mock('@/app/lib/shutdown', async original => ({
  ...(await original<object>()),
  START_WAIT_MS: 300,
  shutDownOnSignal: (options: unknown) => {
    h.state.options = options;
  },
}));
vi.mock('@/app/api/_lib/workers/crawler-worker', () => ({
  crawlerWorker: {
    start: async () => void h.calls.push('crawler start'),
    stop: async () => {
      await h.state.stopCrawler();
      h.calls.push('crawler stop');
    },
  },
}));
vi.mock('@/app/api/_lib/scheduler/crawler-scheduler', () => ({
  crawlerScheduler: {
    start: () => void h.calls.push('scheduler start'),
    stop: () => void h.calls.push('scheduler stop'),
  },
}));
vi.mock('@/app/api/_lib/workers/heartbeat', () => ({
  startHeartbeat: () => () => void h.calls.push('heartbeat stop'),
}));
vi.mock('@/app/workers/supply-chain-notify-worker', () => ({
  startSupplyChainNotify: async () => {
    h.calls.push('notify start');
    await h.state.startNotify();
  },
  stopSupplyChainNotify: async () => {
    await h.state.stopNotify();
    h.calls.push('notify stop');
  },
}));
vi.mock('@/app/workers/external-notify-worker', async original => ({
  ...(await original<object>()),
  externalNotifyEnabled: () => true,
  startExternalNotify: async () => void h.calls.push('external start'),
  stopExternalNotify: async () => void h.calls.push('external stop'),
}));
vi.mock('@/app/workers/acknowledger-retention-worker', async original => ({
  ...(await original<object>()),
  startAcknowledgerRetention: async () => undefined,
  stopAcknowledgerRetention: async () => undefined,
}));

const load = async () => {
  vi.resetModules();
  await import('@/worker');
  return h.state.options as ShutdownOptions;
};
/** Whether a promise has ended by now. */
const ended = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise(resolve => setTimeout(resolve, 20));
  return done;
};

describe('worker.ts', () => {
  beforeEach(() => {
    for (const name of Object.keys(process.env))
      if (name.endsWith('_ENABLED')) vi.stubEnv(name, '');
    h.calls.length = 0;
    h.state.stopCrawler = async () => undefined;
    h.state.startNotify = async () => undefined;
    h.state.stopNotify = async () => undefined;
  });

  afterEach(() => vi.unstubAllEnvs());

  it('waits for the workers, then for what each job holds, and closes the database at the end', async () => {
    const workers = h.gate();
    const notify = h.gate();
    h.state.stopCrawler = () => workers.promise;
    h.state.stopNotify = () => notify.promise;
    const { stop, last } = await load();
    // (the last job that is on here: the start is over)
    await vi.waitFor(() => expect(h.calls).toContain('external start'));
    const end = stop();
    expect(await ended(end)).toBe(false);
    expect(h.calls).toContain('scheduler stop');
    expect(h.calls).not.toContain('crawler stop');
    workers.open();
    expect(await ended(end)).toBe(false);
    expect(h.calls).toContain('crawler stop');
    expect(h.calls).not.toContain('notify stop');
    notify.open();
    await end;
    expect(h.calls).toContain('notify stop');
    expect(h.calls).not.toContain('disconnect');
    await last();
    expect(h.calls.at(-1)).toBe('disconnect');
  });

  it('a job that fails to stop does not keep the others from it', async () => {
    h.state.stopNotify = () => Promise.reject(new Error('no'));
    const { stop } = await load();
    await stop();
    expect(h.calls).toContain('external stop');
  });

  it('a signal during the start: what is being started is waited for and closed, and nothing more is started', async () => {
    const starting = h.gate();
    h.state.startNotify = () => starting.promise;
    const { stop } = await load();
    await vi.waitFor(() => expect(h.calls).toContain('notify start'));
    const end = stop();
    expect(await ended(end)).toBe(false);
    starting.open();
    await end;
    expect(h.calls).toContain('notify stop');
    expect(h.calls).not.toContain('external start');
  });

  it('a start that never ends (no Redis) is not waited for long, and its jobs are stopped', async () => {
    h.state.startNotify = () => new Promise(() => undefined);
    const { stop } = await load();
    await vi.waitFor(() => expect(h.calls).toContain('notify start'));
    const started = performance.now();
    await stop();
    expect(performance.now() - started).toBeGreaterThan(250);
    expect(h.calls).toContain('notify stop');
  }, 10_000);

  it('a start that fails after the signal does not end the process', async () => {
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    const starting = h.gate();
    h.state.startNotify = async () => {
      await starting.promise;
      throw new Error('the queue is closed');
    };
    const { stop } = await load();
    await vi.waitFor(() => expect(h.calls).toContain('notify start'));
    const end = stop();
    starting.open();
    await end;
    expect(exit).not.toHaveBeenCalled();
    expect(h.calls).toContain('external stop');
    exit.mockRestore();
  });

  it('reads no .env, and starts no opt-in job', async () => {
    await load();
    await vi.waitFor(() => expect(h.calls).toContain('external start'));
    expect(
      Object.entries(process.env).filter(
        ([name, value]) => name.endsWith('_ENABLED') && value
      )
    ).toEqual([]);
  });
});

it('server.ts waits for its jobs, and keeps the password threads until then', () => {
  const text = readFileSync('server.ts', 'utf8');
  const stop = text.slice(text.indexOf('shutDownOnSignal({'));
  const order = [
    'crawlerScheduler.stop()',
    'await crawlerWorker.stop()',
    'passwordPool',
    'last: () => prisma.$disconnect()',
  ].map(part => stop.indexOf(part));
  expect(order.every(at => at > 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

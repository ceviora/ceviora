/**
 * The shared fail-open JSON cache of the news fetch (validators, robots.txt): a lazy connection, a TTL, a miss on
 * anything unexpected, recovery from a connection that ended, and a 2 second timeout.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  clients: [] as Array<Record<string, any>>,
  make: undefined as undefined | (() => Record<string, any>),
}));

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() },
}));
vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: vi.fn(() => {
    const client = h.make!();
    h.clients.push(client);
    return client;
  }),
}));

import { FailOpenJsonCache } from '@/app/lib/news/redis-json-cache';

const schema = z.object({ n: z.number() });
const fakeRedis = () => {
  const data = new Map<string, string>();
  return {
    status: 'ready',
    data,
    get: vi.fn(async (k: string) => data.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      data.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k: string) => (data.delete(k) ? 1 : 0)),
    disconnect: vi.fn(),
  };
};
const cache = () =>
  new FailOpenJsonCache({ label: 'test-cache', ttlSeconds: 60, schema });

beforeEach(() => {
  vi.clearAllMocks();
  h.clients.length = 0;
  h.make = fakeRedis;
});
afterEach(() => vi.useRealTimers());

describe('FailOpenJsonCache', () => {
  it('does not connect until it is used', async () => {
    const { createRedisClient } = await import('@/lib/config/redis.config');
    cache();
    expect(createRedisClient).not.toHaveBeenCalled();
  });

  it('round-trips with the default TTL, and a per-call TTL', async () => {
    const c = cache();
    await c.set('k', { n: 1 });
    expect(h.clients[0]!.set).toHaveBeenCalledWith('k', '{"n":1}', 'EX', 60);
    await c.set('k2', { n: 2 }, 1800);
    expect(h.clients[0]!.set).toHaveBeenLastCalledWith(
      'k2',
      '{"n":2}',
      'EX',
      1800
    );
    expect(await c.get('k')).toEqual({ n: 1 });
    await c.delete('k');
    expect(await c.get('k')).toBeNull();
  });

  it('does not write a value the schema refuses, and reads one it refuses as a miss', async () => {
    const c = cache();
    await c.set('bad', { n: 'x' } as never);
    expect(
      h.clients.length === 0 || h.clients[0]!.set.mock.calls.length === 0
    ).toBe(true);
    await c.get('k'); // creates the client
    h.clients[0]!.data.set('k', 'not json');
    expect(await c.get('k')).toBeNull();
    h.clients[0]!.data.set('k', '{"n":"x"}');
    expect(await c.get('k')).toBeNull();
  });

  it('gives up after 2 seconds (a miss) and warns with the label', async () => {
    vi.useFakeTimers();
    h.make = () => ({
      ...fakeRedis(),
      get: vi.fn(() => new Promise(() => undefined)),
    });
    const pending = cache().get('k');
    await vi.advanceTimersByTimeAsync(2001);
    await expect(pending).resolves.toBeNull();
    expect(String(h.warn.mock.calls[0]![0])).toContain(
      'test-cache cache read failed'
    );
  });

  it('builds a new client after the old one ended (failing open on the call that hit it)', async () => {
    h.make = () => {
      const client = fakeRedis();
      if (h.clients.length === 0)
        client.get = vi.fn(async () => {
          client.status = 'end';
          throw new Error('Connection is closed.');
        });
      return client;
    };
    const c = cache();
    expect(await c.get('k')).toBeNull();
    expect(h.clients[0]!.disconnect).toHaveBeenCalledTimes(1);
    await c.set('k', { n: 3 });
    expect(h.clients).toHaveLength(2);
    expect(await c.get('k')).toEqual({ n: 3 });
  });

  it('keeps the client after an error that did not end it', async () => {
    h.make = () => ({
      ...fakeRedis(),
      get: vi.fn(async () => {
        throw new Error('WRONGTYPE');
      }),
    });
    const c = cache();
    await c.get('k');
    await c.get('k');
    expect(h.clients).toHaveLength(1);
    expect(h.clients[0]!.disconnect).not.toHaveBeenCalled();
  });

  it('set and delete fail open too', async () => {
    h.make = () => ({
      ...fakeRedis(),
      set: vi.fn(async () => {
        throw new Error('down');
      }),
      del: vi.fn(async () => {
        throw new Error('down');
      }),
    });
    const c = cache();
    await expect(c.set('k', { n: 1 })).resolves.toBeUndefined();
    await expect(c.delete('k')).resolves.toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(2);
  });
});

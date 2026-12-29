/**
 * The Redis-backed ETag / Last-Modified store: round trip, hashed keys, TTL, validation of what goes in and what comes
 * out, the 2 second ceiling, and a client that ended (retryStrategy null) being rebuilt on the next call.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type FakeRedis = {
  status: string;
  data: Map<string, string>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

const h = vi.hoisted(() => ({
  clients: [] as FakeRedis[],
  make: undefined as undefined | (() => FakeRedis),
  warn: vi.fn(),
}));

vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: vi.fn(() => h.make!()),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() },
}));

function fakeRedis(): FakeRedis {
  const data = new Map<string, string>();
  const client: FakeRedis = {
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
  h.clients.push(client);
  return client;
}

const URL_A = 'https://feeds.example.com/a.xml';
const URL_B = 'https://feeds.example.com/b.xml';

async function newStore() {
  const mod = await import('@/app/lib/news/rss-validator-store');
  return { store: new mod.RedisFeedValidatorStore(), ...mod };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  h.clients.length = 0;
  h.make = fakeRedis;
});
afterEach(() => vi.useRealTimers());

describe('RedisFeedValidatorStore', () => {
  it('does not create a client until it is used (nothing connects at import)', async () => {
    const { createRedisClient } = await import('@/lib/config/redis.config');
    await newStore();
    expect(createRedisClient).not.toHaveBeenCalled();
  });

  it('round-trips set -> get, with a TTL', async () => {
    const { store, VALIDATOR_TTL_SECONDS } = await newStore();
    await store.set(URL_A, {
      etag: '"abc"',
      lastModified: 'Tue, 10 Nov 2026 00:00:00 GMT',
    });
    expect(await store.get(URL_A)).toEqual({
      etag: '"abc"',
      lastModified: 'Tue, 10 Nov 2026 00:00:00 GMT',
    });
    const args = h.clients[0]!.set.mock.calls[0]!;
    expect(args.slice(2)).toEqual(['EX', VALIDATOR_TTL_SECONDS]);
  });

  it('uses a different key for a different URL, and the key does not contain the URL', async () => {
    const { store, validatorKey } = await newStore();
    expect(validatorKey(URL_A)).not.toBe(validatorKey(URL_B));
    expect(validatorKey(URL_A)).toBe(validatorKey(URL_A));
    expect(validatorKey(URL_A)).not.toContain('example.com');
    await store.set(URL_A, { etag: '"a"' });
    expect(await store.get(URL_B)).toBeNull();
  });

  it('delete removes the value', async () => {
    const { store } = await newStore();
    await store.set(URL_A, { etag: '"a"' });
    await store.delete(URL_A);
    expect(await store.get(URL_A)).toBeNull();
  });

  it.each([
    ['513 characters', { etag: 'a'.repeat(513) }],
    ['a non-ASCII character', { etag: '"ÿ"' }],
    ['CR / LF', { lastModified: 'x\r\nX-Evil: 1' }],
    ['an empty value', { etag: '' }],
    ['no validator at all', {}],
  ])('does not call Redis for a value with %s', async (_n, validators) => {
    const { store } = await newStore();
    await store.set(URL_A, validators);
    expect(
      h.clients.length === 0 || h.clients[0]!.set.mock.calls.length === 0
    ).toBe(true);
  });

  it('accepts exactly 512 characters', async () => {
    const { store } = await newStore();
    await store.set(URL_A, { etag: 'a'.repeat(512) });
    expect(h.clients[0]!.set).toHaveBeenCalledTimes(1);
  });

  it('returns null for a stored value that is garbage or fails the schema', async () => {
    const { store, validatorKey } = await newStore();
    await store.get(URL_A); // creates the client
    h.clients[0]!.data.set(validatorKey(URL_A), 'not json');
    expect(await store.get(URL_A)).toBeNull();
    h.clients[0]!.data.set(
      validatorKey(URL_A),
      JSON.stringify({ etag: 'a\r\nb' })
    );
    expect(await store.get(URL_A)).toBeNull();
    h.clients[0]!.data.set(validatorKey(URL_A), JSON.stringify({}));
    expect(await store.get(URL_A)).toBeNull();
  });

  it('get gives up after 2 seconds and returns null', async () => {
    vi.useFakeTimers();
    const { store } = await newStore();
    h.make = () => {
      const c = fakeRedis();
      c.get = vi.fn(() => new Promise(() => undefined));
      return c;
    };
    const pending = store.get(URL_A);
    await vi.advanceTimersByTimeAsync(2001);
    await expect(pending).resolves.toBeNull();
    expect(h.warn).toHaveBeenCalled();
  });

  it('builds a new client after the old one ended, failing open on the call that hit it', async () => {
    const { store } = await newStore();
    h.make = () => {
      const c = fakeRedis();
      if (h.clients.length === 1) {
        c.get = vi.fn(async () => {
          c.status = 'end';
          throw new Error('Connection is closed.');
        });
      }
      return c;
    };
    expect(await store.get(URL_A)).toBeNull(); // fails open
    expect(h.clients[0]!.disconnect).toHaveBeenCalledTimes(1);

    await store.set(URL_A, { etag: '"a"' }); // a new client
    expect(h.clients).toHaveLength(2);
    expect(await store.get(URL_A)).toEqual({ etag: '"a"' });
  });

  it('keeps the client after an error that did not end it', async () => {
    const { store } = await newStore();
    h.make = () => {
      const c = fakeRedis();
      c.get = vi.fn(async () => {
        throw new Error('WRONGTYPE');
      });
      return c;
    };
    await store.get(URL_A);
    await store.get(URL_A);
    expect(h.clients).toHaveLength(1);
    expect(h.clients[0]!.disconnect).not.toHaveBeenCalled();
  });

  it('set and delete fail open too', async () => {
    const { store } = await newStore();
    h.make = () => {
      const c = fakeRedis();
      c.set = vi.fn(async () => {
        throw new Error('down');
      });
      c.del = vi.fn(async () => {
        throw new Error('down');
      });
      return c;
    };
    await expect(store.set(URL_A, { etag: '"a"' })).resolves.toBeUndefined();
    await expect(store.delete(URL_A)).resolves.toBeUndefined();
  });
});

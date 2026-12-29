import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { warn, error } = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn() }));

vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: { debug: vi.fn(), info: vi.fn(), warn, error },
}));

import {
  createRedisClient,
  findRedisConfigConflicts,
  getBullMQConnection,
  getRedisConfig,
  getRedisUrl,
  resolveRedisConnection,
} from '@/lib/config/redis.config';
import {
  isLazyInstanceCreated,
  lazyInstance,
} from '@/lib/config/lazy-instance';

describe('resolveRedisConnection', () => {
  it('parses REDIS_URL (host / port / username / password / db)', () => {
    expect(
      resolveRedisConnection({
        REDIS_URL: 'redis://app:s3cret@cache.internal:6400/3',
      })
    ).toEqual({
      host: 'cache.internal',
      port: 6400,
      username: 'app',
      password: 's3cret',
      db: 3,
    });
  });

  it('decodes a percent-encoded password in REDIS_URL', () => {
    const info = resolveRedisConnection({
      REDIS_URL: 'redis://:p%40ss%2Fw%3Ard@localhost:36379',
    });
    expect(info.password).toBe('p@ss/w:rd');
    expect(info.username).toBeUndefined();
  });

  it('uses 6379 when REDIS_URL has no port, and ignores BASE_PORT_OFFSET', () => {
    expect(
      resolveRedisConnection({
        REDIS_URL: 'redis://cache.internal',
        BASE_PORT_OFFSET: '30000',
      })
    ).toEqual({
      host: 'cache.internal',
      port: 6379,
      db: 0,
    });
  });

  it('enables tls for rediss:', () => {
    expect(
      resolveRedisConnection({
        REDIS_URL: 'rediss://:pw@secure.example.com:6380',
      }).tls
    ).toEqual({});
    expect(
      resolveRedisConnection({ REDIS_URL: 'redis://localhost:6380' }).tls
    ).toBeUndefined();
  });

  it('falls back to REDIS_PASSWORD when REDIS_URL has no password, but never overrides the URL password', () => {
    expect(
      resolveRedisConnection({
        REDIS_URL: 'redis://cache:6400',
        REDIS_PASSWORD: 'env-pw',
      }).password
    ).toBe('env-pw');
    expect(
      resolveRedisConnection({
        REDIS_URL: 'redis://:url-pw@cache:6400',
        REDIS_PASSWORD: 'env-pw',
      }).password
    ).toBe('url-pw');
  });

  it('prefers REDIS_URL over REDIS_HOST / REDIS_PORT', () => {
    const info = resolveRedisConnection({
      REDIS_URL: 'redis://url-host:7000',
      REDIS_HOST: 'env-host',
      REDIS_PORT: '7001',
    });
    expect(info).toMatchObject({ host: 'url-host', port: 7000 });
  });

  it('uses REDIS_HOST / REDIS_PORT / REDIS_PASSWORD / REDIS_DB as they are (no offset added to REDIS_PORT)', () => {
    expect(
      resolveRedisConnection({
        REDIS_HOST: 'redis.internal',
        REDIS_PORT: '36379',
        REDIS_PASSWORD: 'pw',
        REDIS_DB: '2',
        BASE_PORT_OFFSET: '30000',
      })
    ).toEqual({ host: 'redis.internal', port: 36379, password: 'pw', db: 2 });
  });

  it('defaults to localhost and 6379 + BASE_PORT_OFFSET (30000), adding the offset once', () => {
    expect(resolveRedisConnection({})).toEqual({
      host: 'localhost',
      port: 36379,
      db: 0,
    });
  });

  it('honours a custom BASE_PORT_OFFSET (including 0)', () => {
    expect(resolveRedisConnection({ BASE_PORT_OFFSET: '14000' }).port).toBe(
      20379
    );
    expect(resolveRedisConnection({ BASE_PORT_OFFSET: '0' }).port).toBe(6379);
  });

  it('treats empty values as unset', () => {
    expect(
      resolveRedisConnection({
        REDIS_URL: '',
        REDIS_PORT: '',
        BASE_PORT_OFFSET: '',
      }).port
    ).toBe(36379);
  });

  it('rejects an invalid BASE_PORT_OFFSET and out-of-range ports', () => {
    expect(() => resolveRedisConnection({ BASE_PORT_OFFSET: 'abc' })).toThrow(
      RangeError
    );
    expect(() => resolveRedisConnection({ BASE_PORT_OFFSET: '-1' })).toThrow(
      RangeError
    );
    // 6379 + 60000 = 66379 (the double-offset bug showed up as this port)
    expect(() => resolveRedisConnection({ BASE_PORT_OFFSET: '60000' })).toThrow(
      RangeError
    );
    expect(() => resolveRedisConnection({ REDIS_PORT: '70000' })).toThrow(
      RangeError
    );
    expect(() => resolveRedisConnection({ REDIS_PORT: 'x' })).toThrow(
      RangeError
    );
  });

  it('rejects an invalid REDIS_URL without leaking its content', () => {
    expect(() =>
      resolveRedisConnection({ REDIS_URL: 'not a url with secret-token' })
    ).toThrow('REDIS_URL is not a valid URL');
    let message = '';
    try {
      resolveRedisConnection({ REDIS_URL: 'http://:topsecret@localhost:1' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/redis: or rediss:/);
    expect(message).not.toContain('topsecret');
  });
});

describe('REDIS_URL conflicts', () => {
  it('lists the variables that disagree with REDIS_URL (names only)', () => {
    expect(
      findRedisConfigConflicts({
        REDIS_URL: 'redis://:url-pw@cache:6400',
        REDIS_HOST: 'other',
        REDIS_PORT: '6401',
        REDIS_PASSWORD: 'different',
      })
    ).toEqual(['REDIS_HOST', 'REDIS_PORT', 'REDIS_PASSWORD']);
  });

  it('reports nothing when the variables agree, are unset, or there is no REDIS_URL', () => {
    expect(
      findRedisConfigConflicts({
        REDIS_URL: 'redis://:pw@redis:6379',
        REDIS_HOST: 'redis',
        REDIS_PORT: '6379',
        REDIS_PASSWORD: 'pw',
      })
    ).toEqual([]);
    expect(findRedisConfigConflicts({ REDIS_URL: 'redis://redis' })).toEqual(
      []
    );
    expect(
      findRedisConfigConflicts({ REDIS_HOST: 'x', REDIS_PORT: '1' })
    ).toEqual([]);
  });

  it('warns once with the variable names and never with the password', () => {
    warn.mockClear();
    const env = {
      REDIS_URL: 'redis://:url-secret@cache-conflict:6400',
      REDIS_HOST: 'other-conflict',
      REDIS_PASSWORD: 'env-secret',
    };
    resolveRedisConnection(env);
    resolveRedisConnection(env);

    expect(warn).toHaveBeenCalledTimes(1);
    const message = JSON.stringify(warn.mock.calls);
    expect(message).toContain('REDIS_HOST');
    expect(message).toContain('REDIS_PASSWORD');
    expect(message).not.toContain('url-secret');
    expect(message).not.toContain('env-secret');
  });
});

describe('getRedisConfig / getRedisUrl / getBullMQConnection', () => {
  beforeEach(() => {
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('REDIS_HOST', '');
    vi.stubEnv('REDIS_PORT', '');
    vi.stubEnv('REDIS_PASSWORD', '');
    vi.stubEnv('BASE_PORT_OFFSET', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to port 36379 (not 46379)', () => {
    const config = getRedisConfig();
    expect(config.port).toBe(36379);
    expect(config.lazyConnect).toBe(true);
  });

  it('builds a URL from the resolved connection and hides nothing it was given', () => {
    vi.stubEnv('REDIS_PASSWORD', 'p w');
    expect(getRedisUrl()).toBe('redis://:p%20w@localhost:36379');
  });

  it('returns REDIS_URL as is when it is valid', () => {
    vi.stubEnv('REDIS_URL', 'redis://:pw@cache:6400/1');
    expect(getRedisUrl()).toBe('redis://:pw@cache:6400/1');
  });

  it('gives BullMQ the options it requires', () => {
    vi.stubEnv('REDIS_PASSWORD', 'pw');
    const conn = getBullMQConnection();
    expect(conn).toMatchObject({
      host: 'localhost',
      port: 36379,
      password: 'pw',
      db: 0,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    expect(getBullMQConnection({ db: 5 }).db).toBe(5);
  });
});

describe('createRedisClient', () => {
  const clients: Array<{ disconnect: () => void }> = [];
  const make = (...args: Parameters<typeof createRedisClient>) => {
    const client = createRedisClient(...args);
    clients.push(client);
    return client;
  };

  beforeEach(() => {
    warn.mockClear();
    error.mockClear();
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('REDIS_HOST', '');
    vi.stubEnv('REDIS_PASSWORD', '');
    vi.stubEnv('REDIS_PORT', '1');
  });
  afterEach(() => {
    clients.splice(0).forEach(c => c.disconnect());
    vi.unstubAllEnvs();
  });

  it('does not connect on creation (lazyConnect)', () => {
    const client = make();
    expect(client.options.lazyConnect).toBe(true);
    expect(client.status).toBe('wait');
  });

  it('applies the resolved connection and lets overrides win', () => {
    const client = make({ keyPrefix: 'x:', maxRetriesPerRequest: 1, db: 4 });
    expect(client.options).toMatchObject({
      host: 'localhost',
      port: 1,
      keyPrefix: 'x:',
      maxRetriesPerRequest: 1,
      db: 4,
    });
  });

  it('always has an error handler, so error events do not throw', () => {
    const client = make();
    expect(client.listenerCount('error')).toBeGreaterThan(0);
    expect(() => client.emit('error', new Error('boom'))).not.toThrow();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('still attaches the handler when lazyConnect is overridden to false', () => {
    vi.stubEnv('REDIS_PORT', '1');
    const client = make({ lazyConnect: false });
    expect(client.listenerCount('error')).toBeGreaterThan(0);
  });

  it('collapses consecutive identical errors into one log line and reports the count on a different error', () => {
    const client = make({ label: 'test' });
    for (let i = 0; i < 5; i++)
      client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:1'));
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    client.emit('error', new Error('another failure'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('repeated 4 more times');
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('reports the repeat count when the connection recovers, then logs a recurrence again', () => {
    const client = make();
    client.emit('error', new Error('down'));
    client.emit('error', new Error('down'));
    client.emit('ready');
    expect(warn).toHaveBeenCalledTimes(1);
    client.emit('error', new Error('down'));
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('does not put the password in the log message', () => {
    vi.stubEnv('REDIS_PASSWORD', 'topsecret');
    const client = make();
    client.emit('error', new Error('auth failed'));
    expect(JSON.stringify(error.mock.calls)).not.toContain('topsecret');
  });
});

describe('lazyInstance', () => {
  it('does not run the factory until first use, then reuses the instance', () => {
    const factory = vi.fn(() => ({
      n: 1,
      inc() {
        this.n += 1;
        return this.n;
      },
    }));
    const lazy = lazyInstance(factory);
    expect(factory).not.toHaveBeenCalled();
    expect(isLazyInstanceCreated(lazy)).toBe(false);

    expect(lazy.inc()).toBe(2);
    expect(lazy.n).toBe(2);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(isLazyInstanceCreated(lazy)).toBe(true);
  });

  it('does not construct the instance when `then` is read (await / Promise.resolve)', async () => {
    const factory = vi.fn(() => ({ ready: true }));
    const lazy = lazyInstance(factory);

    expect((lazy as { then?: unknown }).then).toBeUndefined();
    await Promise.resolve(lazy);
    expect(factory).not.toHaveBeenCalled();
    expect(isLazyInstanceCreated(lazy)).toBe(false);
  });

  it('supports instanceof through the prototype of the real instance', () => {
    class Thing {}
    const lazy = lazyInstance(() => new Thing());
    expect(lazy instanceof Thing).toBe(true);
  });

  it('keeps private fields working (methods are bound to the real instance)', () => {
    class Counter {
      #count = 0;
      inc() {
        return ++this.#count;
      }
    }
    const lazy = lazyInstance(() => new Counter());
    expect(lazy.inc()).toBe(1);
    expect(lazy.inc()).toBe(2);
  });
});

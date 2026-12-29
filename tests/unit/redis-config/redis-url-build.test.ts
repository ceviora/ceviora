// @vitest-environment node
/**
 * getRedisUrl() builds the URL from the resolved connection (TPA-8). Round trip: getRedisUrl() -> use it as REDIS_URL
 * -> resolveRedisConnection() must give the original connection back. Values are synthetic dummies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRedisUrl, resolveRedisConnection } from '@/lib/config/redis.config';

const CLEARED = [
  'REDIS_URL',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_PASSWORD',
  'REDIS_DB',
  'BASE_PORT_OFFSET',
] as const;

describe('getRedisUrl round trip through resolveRedisConnection', () => {
  beforeEach(() => {
    for (const k of CLEARED) vi.stubEnv(k, '');
  });
  afterEach(() => vi.unstubAllEnvs());

  function roundTrip() {
    const original = resolveRedisConnection();
    const url = getRedisUrl();
    for (const k of CLEARED) vi.stubEnv(k, '');
    vi.stubEnv('REDIS_URL', url);
    return { original, url, again: resolveRedisConnection() };
  }

  it('keeps tls (rediss), username, password and db', () => {
    vi.stubEnv('REDIS_URL', 'rediss://svc:dummy-pw@cache.example:6400/2');
    const { original, url, again } = roundTrip();
    expect(url.startsWith('rediss://')).toBe(true);
    expect(original.tls).toEqual({});
    expect(again).toEqual(original);
  });

  it('keeps a username without a password', () => {
    vi.stubEnv('REDIS_URL', 'redis://svc-only@cache.example:6400');
    const { original, url, again } = roundTrip();
    expect(url).toBe('redis://svc-only@cache.example:6400');
    expect(original.username).toBe('svc-only');
    expect(original.password).toBeUndefined();
    expect(again).toEqual(original);
  });

  it('brackets an IPv6 host', () => {
    vi.stubEnv('REDIS_URL', 'redis://[::1]:6400/1');
    const { original, url, again } = roundTrip();
    expect(original.host).toBe('::1');
    expect(url).toBe('redis://[::1]:6400/1');
    expect(again).toEqual(original);
  });

  it('brackets an IPv6 host given through REDIS_HOST', () => {
    vi.stubEnv('REDIS_HOST', '::1');
    vi.stubEnv('REDIS_PORT', '6400');
    const { original, url, again } = roundTrip();
    expect(url).toBe('redis://[::1]:6400');
    expect(again).toEqual(original);
  });

  it('merges REDIS_PASSWORD into the URL when REDIS_URL has no password', () => {
    vi.stubEnv('REDIS_URL', 'redis://cache.example:6400/3');
    vi.stubEnv('REDIS_PASSWORD', 'dummy p/w:1');
    const { original, url, again } = roundTrip();
    expect(original.password).toBe('dummy p/w:1');
    expect(url).toBe('redis://:dummy%20p%2Fw%3A1@cache.example:6400/3');
    expect(again).toEqual(original);
  });

  it('omits the db segment for db 0 and the auth part without credentials', () => {
    vi.stubEnv('REDIS_HOST', 'cache.example');
    vi.stubEnv('REDIS_PORT', '6400');
    const { url, original, again } = roundTrip();
    expect(url).toBe('redis://cache.example:6400');
    expect(again).toEqual(original);
  });
});

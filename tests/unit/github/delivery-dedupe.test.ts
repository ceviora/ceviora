// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDeliveryStore,
  type DeliveryCache,
} from '@/app/lib/github/delivery-dedupe';

const factory = vi.hoisted(() => vi.fn());
vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: (...args: unknown[]) => factory(...args),
}));

/** A Map with Redis's NX meaning for `set`. */
function fakeRedis(options: { failSet?: boolean; failDel?: boolean } = {}) {
  const data = new Map<string, string>();
  const setCalls: unknown[][] = [];
  return {
    data,
    setCalls,
    // NX only when the caller asks for it, as real Redis does: a dropped 'NX' would overwrite and never report a duplicate.
    async set(key: string, value: string, ...rest: unknown[]) {
      setCalls.push([key, value, ...rest]);
      if (options.failSet) throw new Error('down');
      if (rest.includes('NX') && data.has(key)) return null;
      data.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      if (options.failDel) throw new Error('down');
      return data.delete(key) ? 1 : 0;
    },
  };
}
const fakeCache = (): DeliveryCache & { ids: Set<string> } => {
  const ids = new Set<string>();
  return {
    ids,
    has: id => ids.has(id),
    set: id => ids.add(id),
    delete: id => ids.delete(id),
  };
};

describe('createDeliveryStore', () => {
  it('claims once through Redis, then reports a duplicate', async () => {
    const redis = fakeRedis();
    const store = createDeliveryStore({
      redis: () => redis as never,
      cache: fakeCache(),
    });
    expect(await store.claim('d1')).toBe(true);
    expect(await store.claim('d1')).toBe(false);
    expect(await store.claim('d2')).toBe(true);
  });

  it('claims with a 24-hour expiry and only if absent (EX 86400 NX)', async () => {
    const redis = fakeRedis();
    const store = createDeliveryStore({
      redis: () => redis as never,
      cache: fakeCache(),
    });
    await store.claim('d1');
    expect(redis.setCalls).toHaveLength(1);
    expect(redis.setCalls[0]!.slice(1)).toEqual(['1', 'EX', 86400, 'NX']);
    expect(String(redis.setCalls[0]![0])).toContain('d1');
  });

  it('falls back to the cache when Redis throws, and still tells a duplicate', async () => {
    const cache = fakeCache();
    const store = createDeliveryStore({
      redis: () => fakeRedis({ failSet: true }) as never,
      cache,
    });
    expect(await store.claim('d1')).toBe(true);
    expect(cache.ids.has('d1')).toBe(true);
    expect(await store.claim('d1')).toBe(false);
  });

  it('uses the cache alone when there is no Redis client', async () => {
    const store = createDeliveryStore({
      redis: () => null,
      cache: fakeCache(),
    });
    expect(await store.claim('d1')).toBe(true);
    expect(await store.claim('d1')).toBe(false);
  });

  it('release removes the record from both, so a redelivery is claimed again', async () => {
    const redis = fakeRedis();
    const cache = fakeCache();
    cache.set('d1', true);
    const store = createDeliveryStore({ redis: () => redis as never, cache });
    await redis.set('github:webhook:delivery:d1', '1');
    await store.release('d1');
    expect(redis.data.size).toBe(0);
    expect(cache.ids.size).toBe(0);
    expect(await store.claim('d1')).toBe(true);
  });

  it('release survives a Redis failure', async () => {
    const cache = fakeCache();
    cache.set('d1', true);
    const store = createDeliveryStore({
      redis: () => fakeRedis({ failDel: true }) as never,
      cache,
    });
    await expect(store.release('d1')).resolves.toBeUndefined();
    expect(cache.ids.size).toBe(0);
  });
});

describe('the shared store (redisDeliveryStore)', () => {
  beforeEach(() => {
    vi.resetModules();
    factory.mockReset();
  });

  it('builds one lazy Redis client on first use and claims through it', async () => {
    const redis = fakeRedis();
    factory.mockReturnValue(redis);
    const { redisDeliveryStore } =
      await import('@/app/lib/github/delivery-dedupe');
    expect(factory).not.toHaveBeenCalled(); // nothing at import
    expect(await redisDeliveryStore.claim('s1')).toBe(true);
    expect(await redisDeliveryStore.claim('s1')).toBe(false);
    await redisDeliveryStore.release('s1');
    expect(await redisDeliveryStore.claim('s1')).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('falls back to the process cache when the client cannot be built', async () => {
    factory.mockImplementation(() => {
      throw new Error('no redis');
    });
    const { redisDeliveryStore } =
      await import('@/app/lib/github/delivery-dedupe');
    expect(await redisDeliveryStore.claim('s2')).toBe(true);
    expect(await redisDeliveryStore.claim('s2')).toBe(false);
    await redisDeliveryStore.release('s2');
    expect(await redisDeliveryStore.claim('s2')).toBe(true);
  });
});

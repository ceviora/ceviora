/**
 * Drops a webhook delivery that was already handled (`X-GitHub-Delivery`, ADR-0026 §3). Redis when it answers, a
 * bounded in-process cache otherwise. Handling a delivery twice is harmless (it only writes marks), so a failure of
 * Redis never rejects a delivery: it falls back to the process cache. Only a verified delivery reaches this, so an
 * unauthenticated caller cannot fill it.
 */
import { LRUCache } from 'lru-cache';
import type { Redis } from 'ioredis';
import { createRedisClient } from '@/lib/config/redis.config';

const TTL_SECONDS = 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 500;

export interface DeliveryStore {
  /** True when this delivery id was not seen before (and is now recorded). */
  claim(id: string): Promise<boolean>;
  /** Takes the record back (processing failed, so GitHub's redelivery must be handled). */
  release(id: string): Promise<void>;
}

/** The part of the process cache the store uses. */
export interface DeliveryCache {
  has(id: string): boolean;
  set(id: string, value: true): unknown;
  delete(id: string): unknown;
}

const key = (id: string) => `github:webhook:delivery:${id}`;

/** `redis` returns the client to use now, or null when there is none (then only the cache answers). */
export function createDeliveryStore(deps: {
  redis: () => Pick<Redis, 'set' | 'del'> | null;
  cache: DeliveryCache;
}): DeliveryStore {
  return {
    async claim(id) {
      try {
        const set = await deps
          .redis()
          ?.set(key(id), '1', 'EX', TTL_SECONDS, 'NX');
        if (set !== undefined) return set === 'OK';
      } catch {
        // fall through to the process cache
      }
      if (deps.cache.has(id)) return false;
      deps.cache.set(id, true);
      return true;
    },
    async release(id) {
      deps.cache.delete(id);
      try {
        await deps.redis()?.del(key(id));
      } catch {
        // the entry expires by itself
      }
    },
  };
}

let redis: Redis | null = null;

function sharedRedis(): Redis | null {
  if (!redis) {
    try {
      redis = createRedisClient({
        label: 'github-webhook-dedupe',
        maxRetriesPerRequest: 1,
        commandTimeout: REDIS_TIMEOUT_MS,
        connectTimeout: REDIS_TIMEOUT_MS,
      });
    } catch {
      return null;
    }
  }
  return redis;
}

export const redisDeliveryStore: DeliveryStore = createDeliveryStore({
  redis: sharedRedis,
  cache: new LRUCache<string, true>({ max: 10_000, ttl: TTL_SECONDS * 1000 }),
});

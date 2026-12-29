/**
 * A small JSON cache in Redis for the news fetch, shared by the feed validators and the robots.txt results.
 * - Fail-open: Redis down, slow (2 s) or answering something the schema does not accept is a miss on read and a warning
 *   on write / delete. The caller then does the work it would have cached; nothing is lost.
 * - No connection at import (the client is built on first use). With `retryStrategy: () => null` a failed connection
 *   leaves the client in status 'end' for good, so it is dropped and the next call builds a new one.
 * - A value is stored with a TTL (24 h for robots.txt, 7 days for validators, so a dead entry does not stay forever).
 */
import type { Redis } from 'ioredis';
import type { ZodType } from 'zod';
import { createRedisClient } from '@/lib/config/redis.config';
import { logger } from '@/app/lib/monitoring/logger';
import { withTimeout } from './with-timeout';

export const CACHE_REDIS_TIMEOUT_MS = 2000;

export interface FailOpenJsonCacheOptions<T> {
  /** The connection label, and the prefix of the warnings. */
  label: string;
  /** Default TTL of `set`. */
  ttlSeconds: number;
  /** What a stored value must satisfy; anything else is a miss. */
  schema: ZodType<T>;
}

export class FailOpenJsonCache<T> {
  private client: Redis | undefined;

  constructor(private readonly options: FailOpenJsonCacheOptions<T>) {}

  private getClient(): Redis {
    this.client ??= createRedisClient({
      label: this.options.label,
      maxRetriesPerRequest: 1,
      connectTimeout: CACHE_REDIS_TIMEOUT_MS,
      commandTimeout: CACHE_REDIS_TIMEOUT_MS,
      retryStrategy: () => null,
    });
    return this.client;
  }

  private dropIfEnded(): void {
    if (this.client?.status === 'end') {
      this.client.disconnect();
      this.client = undefined;
    }
  }

  private async run<R>(
    action: string,
    work: (client: Redis) => Promise<R>,
    fallback: R
  ): Promise<R> {
    try {
      return await withTimeout(
        work(this.getClient()),
        CACHE_REDIS_TIMEOUT_MS,
        () => new Error('redis timeout')
      );
    } catch (error) {
      this.dropIfEnded();
      logger.warn(`[RSSCrawler] ${this.options.label} cache ${action} failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return fallback;
    }
  }

  async get(key: string): Promise<T | null> {
    const raw = await this.run('read', client => client.get(key), null);
    if (!raw) return null;
    try {
      const parsed = this.options.schema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null; // not JSON
    }
  }

  async set(
    key: string,
    value: T,
    ttlSeconds: number = this.options.ttlSeconds
  ): Promise<void> {
    const data = this.options.schema.safeParse(value);
    if (!data.success) return;
    await this.run(
      'write',
      client => client.set(key, JSON.stringify(data.data), 'EX', ttlSeconds),
      null
    );
  }

  async delete(key: string): Promise<void> {
    await this.run('delete', client => client.del(key), 0);
  }
}

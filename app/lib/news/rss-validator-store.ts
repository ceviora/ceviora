/**
 * The last ETag / Last-Modified of each RSS feed, kept in Redis with a TTL (no table: a schema change is its own PR).
 * Fail-open: when Redis is down, slow or returns something unexpected, the feed is fetched without a condition.
 * That costs one full download and cannot damage data. No connection is made at import (lazy client).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FailOpenJsonCache } from './redis-json-cache';

export interface FeedValidators {
  etag?: string;
  lastModified?: string;
}

export interface FeedValidatorStore {
  get(feedUrl: string): Promise<FeedValidators | null>;
  set(feedUrl: string, validators: FeedValidators): Promise<void>;
  /** Forget a feed's validators (a 200 that carries none, or a feed that was removed). */
  delete(feedUrl: string): Promise<void>;
}

/** Longer than the 30 minute schedule by a wide margin, short enough that a dead feed does not stay forever. */
export const VALIDATOR_TTL_SECONDS = 7 * 24 * 60 * 60;
// header values: printable, no CR / LF (a stored value is sent back as a request header)
const headerValue = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\x20-\x7e]+$/);
const storedSchema = z.object({
  etag: headerValue.optional(),
  lastModified: headerValue.optional(),
});

export function validatorKey(feedUrl: string): string {
  return `rss:validators:${createHash('sha256').update(feedUrl).digest('hex')}`;
}

export class RedisFeedValidatorStore implements FeedValidatorStore {
  // one cache (one lazy connection) per store
  private readonly cache = new FailOpenJsonCache<FeedValidators>({
    label: 'rss-validators',
    ttlSeconds: VALIDATOR_TTL_SECONDS,
    schema: storedSchema,
  });

  async get(feedUrl: string): Promise<FeedValidators | null> {
    const stored = await this.cache.get(validatorKey(feedUrl));
    return stored && (stored.etag || stored.lastModified)
      ? { etag: stored.etag, lastModified: stored.lastModified }
      : null;
  }

  async set(feedUrl: string, validators: FeedValidators): Promise<void> {
    if (!validators.etag && !validators.lastModified) return;
    await this.cache.set(validatorKey(feedUrl), validators);
  }

  /** Forget a feed's validators (a 200 that carries none, or a feed that was removed). */
  async delete(feedUrl: string): Promise<void> {
    await this.cache.delete(validatorKey(feedUrl));
  }
}

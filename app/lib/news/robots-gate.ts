/**
 * The robots.txt check in front of every request of a news feed fetch (U-3, ADR-0024). RFC 9309:
 * - 2xx: the rules for `Ceviora-RSS` (a `*` group when there is none). Read up to 512 KiB, never more. More than
 *   MAX_RULES rules for the agent is "not understood": unavailable.
 * - 4xx (404 and the like): no restriction. EXCEPT 429, which is "back off", so it is treated as unavailable.
 * - 5xx, a network failure, a timeout, a body over the limit, a redirect that leaves the allowlist or ends in a
 *   non-robots answer: unavailable, and the feed is NOT fetched (fail-closed).
 * Kept in Redis (key: sha256 of the host): a 2xx and a 4xx result for 24 hours; an unavailable answer for 30 minutes
 * (the RSS tick), longer when the host sent a Retry-After (at most 24 hours), so a host that is struggling is not asked
 * again every run. Redis failing only costs one extra request (fail-open on the cache).
 *
 * The request is `safeOutboundFetch`: https, port 443, the news host allowlist (a path entry allows its host exactly, so
 * feeds.feedburner.com works, a subdomain of it does not), public addresses only, on every redirect hop. 5 seconds for
 * everything, inside the feed's own budget.
 * Errors carry a closed code (`robots-disallowed` / `robots-unavailable`); the log carries a closed reason. Never the
 * host or the rule text.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '@/app/lib/monitoring/logger';
import {
  UnsafeOutboundUrlError,
  safeOutboundFetch,
} from '@/lib/security/outbound-url';
import {
  readLimitedResponse,
  decodeBody,
} from '@/lib/http/read-limited-response';
import { NEWS_ROBOTS_URL_OPTIONS } from './feed-url';
import { FeedFetchError } from './fetch-result';
import {
  MAX_PATTERN_CHARS,
  MAX_RULES,
  parseRobotsResult,
  policyAllows,
  type RobotsPolicy,
} from './robots';
import { FailOpenJsonCache } from './redis-json-cache';
import { ROBOTS_PRODUCT_NAME } from './user-agent';
import { withTimeout } from './with-timeout';

export const ROBOTS_TTL_SECONDS = 24 * 60 * 60;
/** How long "could not be read" is remembered (the RSS tick); a Retry-After may make it longer, up to ROBOTS_TTL_SECONDS. */
export const ROBOTS_UNAVAILABLE_TTL_SECONDS = 30 * 60;
export const ROBOTS_TIMEOUT_MS = 5000;
export const MAX_ROBOTS_BYTES = 512 * 1024;

/** Why robots.txt could not be read: a closed vocabulary for the log (no host, no text). */
export type RobotsReason =
  | 'status-5xx'
  | 'status-429'
  | 'status-other'
  | 'timeout'
  | 'too-large'
  | 'too-many-rules'
  | 'redirect-refused'
  | 'dns'
  | 'network';

export type RobotsEntry = RobotsPolicy | { kind: 'unavailable' };

export interface RobotsStore {
  get(host: string): Promise<RobotsEntry | null>;
  set(host: string, entry: RobotsEntry, ttlSeconds?: number): Promise<void>;
}

/** What the crawler needs: throws FeedFetchError (closed code) when the URL must not be fetched. */
export interface RobotsGate {
  assertAllowed(url: URL, signal?: AbortSignal): Promise<void>;
}

const entrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allow-all') }),
  z.object({ kind: z.literal('unavailable') }),
  z.object({
    kind: z.literal('rules'),
    rules: z
      .array(
        z.object({
          allow: z.boolean(),
          pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
        })
      )
      .max(MAX_RULES),
  }),
]);

export function robotsKey(host: string): string {
  return `rss:robots:${createHash('sha256').update(host.toLowerCase()).digest('hex')}`;
}

export class RedisRobotsStore implements RobotsStore {
  private readonly cache = new FailOpenJsonCache<RobotsEntry>({
    label: 'rss-robots',
    ttlSeconds: ROBOTS_TTL_SECONDS,
    schema: entrySchema,
  });

  get(host: string): Promise<RobotsEntry | null> {
    return this.cache.get(robotsKey(host));
  }

  set(host: string, entry: RobotsEntry, ttlSeconds?: number): Promise<void> {
    return this.cache.set(robotsKey(host), entry, ttlSeconds);
  }
}

export interface RobotsCheckerDeps {
  userAgent: string;
  store?: RobotsStore;
  fetchImpl?: typeof fetch;
  lookup?: (host: string) => Promise<Array<{ address: string }>>;
  token?: string;
}

/** robots.txt could not be read; `retryAfterSeconds` when the host said when to come back. */
class RobotsUnavailable extends Error {
  constructor(
    readonly reason: RobotsReason,
    readonly retryAfterSeconds: number | null = null
  ) {
    super('robots.txt unavailable');
  }
}

/** Seconds from a Retry-After header (a number of seconds, or an HTTP date), or null. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now()
): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d{1,9}$/.test(text)) return Number(text);
  if (!/[A-Za-z]/.test(text)) return null; // Date.parse would read '-5' as a year
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/** How long an unavailable answer is remembered: the tick, or the host's Retry-After, at most a day. */
export function unavailableTtl(retryAfterSeconds: number | null): number {
  return Math.min(
    ROBOTS_TTL_SECONDS,
    Math.max(ROBOTS_UNAVAILABLE_TTL_SECONDS, retryAfterSeconds ?? 0)
  );
}

function reasonOfStatus(status: number): RobotsReason {
  if (status === 429) return 'status-429';
  return status >= 500 ? 'status-5xx' : 'status-other';
}

function failureOf(error: unknown): RobotsUnavailable {
  if (error instanceof RobotsUnavailable) return error;
  if (error instanceof UnsafeOutboundUrlError)
    return new RobotsUnavailable(
      error.code === 'dns-failure' ? 'dns' : 'redirect-refused'
    );
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
    return new RobotsUnavailable('timeout');
  return new RobotsUnavailable('network');
}

export class RobotsChecker implements RobotsGate {
  private store: RobotsStore | undefined;

  constructor(private readonly deps: RobotsCheckerDeps) {
    this.store = deps.store;
  }

  private getStore(): RobotsStore {
    this.store ??= new RedisRobotsStore();
    return this.store;
  }

  /** The entry of a host: from the cache, else from the network (kept, an unavailable answer for a shorter time). */
  private async entryFor(
    host: string,
    signal?: AbortSignal
  ): Promise<RobotsEntry> {
    const cached = await this.getStore().get(host);
    if (cached) return cached;
    try {
      const policy = await this.fetchPolicy(host, signal);
      await this.getStore().set(host, policy);
      return policy;
    } catch (error) {
      const failure = failureOf(error);
      logger.warn('[RSSCrawler] robots.txt could not be read', {
        reason: failure.reason,
        ...(failure.retryAfterSeconds === null
          ? {}
          : { retryAfterSeconds: failure.retryAfterSeconds }),
      });
      // the feed's own deadline ran out meanwhile: not the host's fault, so not remembered
      if (!signal?.aborted)
        await this.getStore().set(
          host,
          { kind: 'unavailable' },
          unavailableTtl(failure.retryAfterSeconds)
        );
      return { kind: 'unavailable' };
    }
  }

  private fetchPolicy(
    host: string,
    outer?: AbortSignal
  ): Promise<RobotsPolicy> {
    const timeout = AbortSignal.timeout(ROBOTS_TIMEOUT_MS);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    return withTimeout(
      this.requestPolicy(host, signal),
      ROBOTS_TIMEOUT_MS,
      () => new RobotsUnavailable('timeout')
    );
  }

  private async requestPolicy(
    host: string,
    signal: AbortSignal
  ): Promise<RobotsPolicy> {
    const response = await safeOutboundFetch(
      `https://${host}/robots.txt`,
      {
        headers: {
          'User-Agent': this.deps.userAgent,
          Accept: 'text/plain, */*;q=0.1',
        },
        signal,
      },
      {
        fetchImpl: this.deps.fetchImpl,
        lookup: this.deps.lookup,
        ...NEWS_ROBOTS_URL_OPTIONS,
      }
    );
    const { status } = response;
    if (status >= 200 && status < 300) return this.readRules(response);
    await response.body?.cancel().catch(() => undefined);
    if (status >= 400 && status < 500 && status !== 429)
      return { kind: 'allow-all' };
    throw new RobotsUnavailable(
      reasonOfStatus(status),
      parseRetryAfter(response.headers.get('retry-after'))
    );
  }

  private async readRules(response: Response): Promise<RobotsPolicy> {
    const bytes = await readLimitedResponse(
      response,
      MAX_ROBOTS_BYTES,
      () => new RobotsUnavailable('too-large')
    );
    const { rules, overflow } = parseRobotsResult(
      decodeBody(bytes, response.headers.get('content-type')),
      this.deps.token ?? ROBOTS_PRODUCT_NAME
    );
    // a file with more rules than we keep is not understood: fail closed
    if (overflow) throw new RobotsUnavailable('too-many-rules');
    return { kind: 'rules', rules };
  }

  async assertAllowed(url: URL, signal?: AbortSignal): Promise<void> {
    const entry = await this.entryFor(url.hostname.toLowerCase(), signal);
    if (entry.kind === 'unavailable') {
      // the feed's own deadline running out meanwhile is a timeout, not a robots.txt problem
      if (signal?.aborted) throw signal.reason;
      throw new FeedFetchError(
        'robots.txt could not be read',
        false,
        'robots-unavailable'
      );
    }
    if (!policyAllows(entry, url))
      throw new FeedFetchError(
        'robots.txt disallows this fetch',
        false,
        'robots-disallowed'
      );
  }
}

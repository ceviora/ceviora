/**
 * Rate limits for POST /api/ci/check (ADR-0023 §4).
 *
 * - Per client address, only failed authentications are counted. Many pipelines share one NAT or proxy address, so
 *   counting every request there would turn a busy office into 429s, and the CLI fails closed on 429.
 * - Per token, every authenticated submission is counted (a runaway pipeline or a stolen token).
 *
 * The counters live in this process, in their own bounded caches (not the LRU shared with other routes, so filling one
 * cannot evict the other's buckets). Moving them to Redis is a precondition for running more than one instance
 * (ADR-0023 section 4).
 */
import { rateLimitIpKey } from '@/lib/client-ip';
import { LRUCache } from 'lru-cache';

export const CI_AUTH_FAILURES_PER_MINUTE = 20;
export const CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

type Window = { start: number; count: number };

class FixedWindow {
  private readonly windows: LRUCache<string, Window>;

  constructor(
    private readonly max: number,
    capacity: number
  ) {
    this.windows = new LRUCache<string, Window>({
      max: capacity,
      ttl: WINDOW_MS,
    });
  }

  private current(key: string, now: number): Window | undefined {
    const w = this.windows.get(key);
    return w && now - w.start < WINDOW_MS ? w : undefined;
  }

  exhausted(key: string, now: number): boolean {
    return (this.current(key, now)?.count ?? 0) >= this.max;
  }

  /** Takes back one event (a request that was refused before it did any work). */
  refund(key: string, now: number) {
    const w = this.current(key, now);
    if (w && w.count > 0) w.count -= 1;
  }

  /** Counts one event; true when it is over the limit. */
  hit(key: string, now: number): boolean {
    const w = this.current(key, now) ?? { start: now, count: 0 };
    w.count += 1;
    this.windows.set(key, w);
    return w.count > this.max;
  }

  reset() {
    this.windows.clear();
  }
}

const authFailures = new FixedWindow(CI_AUTH_FAILURES_PER_MINUTE, 50_000);
const submissions = new FixedWindow(
  CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE,
  10_000
);

/** The key for a client address: `rateLimitIpKey` (IPv6 addresses are grouped per /64, which one host usually controls whole). */
export const addressKey = rateLimitIpKey;

export const ciRateLimit = {
  /** Before authentication: has this address failed too often? */
  blockedAddress: (ip: string, now = Date.now()) =>
    authFailures.exhausted(addressKey(ip), now),
  /** After a failed authentication. */
  recordFailure: (ip: string, now = Date.now()) =>
    void authFailures.hit(addressKey(ip), now),
  /** After a successful authentication: true when this token is over its limit. */
  overTokenLimit: (tokenId: string, now = Date.now()) =>
    submissions.hit(tokenId, now),
  /** A request that passed overTokenLimit but was refused for capacity: it must not use up the token's allowance. */
  refundToken: (tokenId: string, now = Date.now()) =>
    submissions.refund(tokenId, now),
  /** Tests only. */
  reset: () => {
    authFailures.reset();
    submissions.reset();
  },
};

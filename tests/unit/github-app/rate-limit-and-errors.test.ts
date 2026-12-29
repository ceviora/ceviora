import { describe, expect, it } from 'vitest';
import { AppKeyError } from '@/app/lib/github-app/app-jwt';
import { GithubApiError } from '@/app/lib/github-app/client';
import {
  errorKind,
  isTransient,
  SyncDeadlineError,
} from '@/app/lib/github-app/error-kind';
import {
  INSTALLATION_RETRY_MS,
  NOT_FOUND_BRAKE,
  RateLimitGate,
} from '@/app/lib/github-app/rate-limit';
import {
  DbTimeoutError,
  FindingsNotRecordedError,
  RefLimitError,
} from '@/app/lib/supply-chain/check-service';

describe('rate limit gate', () => {
  const clock = (start = 1_000_000) => {
    let now = start;
    return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
  };

  it('a secondary limit pauses everything until the time, a primary one only that installation', () => {
    const c = clock();
    const gate = new RateLimitGate(c.now);
    gate.record(
      7n,
      new GithubApiError('rate-limited', 403, {
        limit: 'primary',
        retryAfterMs: 5000,
      })
    );
    expect(gate.isBlocked(7n)).toBe(true);
    expect(gate.isBlocked('7')).toBe(true);
    expect(gate.isBlocked(8n)).toBe(false);
    expect(gate.allBlocked()).toBe(false);
    gate.record(
      8n,
      new GithubApiError('rate-limited', 429, {
        limit: 'secondary',
        retryAfterMs: 9000,
      })
    );
    expect(gate.allBlocked()).toBe(true);
    expect(gate.isBlocked(99n)).toBe(true);
    c.advance(5001);
    expect(gate.isBlocked(7n)).toBe(true); // the App-wide pause is still on
    c.advance(4000);
    expect(gate.allBlocked()).toBe(false);
    expect(gate.isBlocked(7n)).toBe(false);
  });

  it('keeps the later of two times, defaults to a minute, and ignores other errors', () => {
    const c = clock();
    const gate = new RateLimitGate(c.now);
    gate.record(
      1n,
      new GithubApiError('rate-limited', 429, {
        limit: 'primary',
        retryAfterMs: 10_000,
      })
    );
    gate.record(
      1n,
      new GithubApiError('rate-limited', 429, {
        limit: 'primary',
        retryAfterMs: 1000,
      })
    );
    c.advance(5000);
    expect(gate.isBlocked(1n)).toBe(true);
    const other = new RateLimitGate(c.now);
    other.record(1n, new GithubApiError('rate-limited', 429));
    expect(other.allBlocked()).toBe(true);
    c.advance(59_000);
    expect(other.allBlocked()).toBe(true);
    c.advance(2000);
    expect(other.allBlocked()).toBe(false);
    other.record(1n, new GithubApiError('server', 502));
    other.record(1n, new Error('x'));
    expect(other.allBlocked()).toBe(false);
  });

  it('defers an installation for a while', () => {
    const c = clock();
    const gate = new RateLimitGate(c.now);
    expect(gate.isDeferred('i')).toBe(false);
    gate.deferInstallation('i');
    expect(gate.isDeferred('i')).toBe(true);
    c.advance(INSTALLATION_RETRY_MS + 1);
    expect(gate.isDeferred('i')).toBe(false);
  });

  it('withdraws removals when 404s pile up with nothing found, and forgets old answers', () => {
    const c = clock();
    const gate = new RateLimitGate(c.now);
    for (let i = 0; i < NOT_FOUND_BRAKE - 1; i++) gate.recordProbe(false);
    expect(gate.removalAllowed()).toBe(true);
    gate.recordProbe(false);
    expect(gate.removalAllowed()).toBe(false);
    gate.recordProbe(true);
    expect(gate.removalAllowed()).toBe(true);
    const later = new RateLimitGate(c.now);
    for (let i = 0; i < 5; i++) later.recordProbe(false);
    expect(later.removalAllowed()).toBe(false);
    c.advance(11 * 60 * 1000);
    expect(later.removalAllowed()).toBe(true);
  });
});

describe('errorKind / isTransient', () => {
  it('names an error without its message', () => {
    expect(errorKind(new GithubApiError('server', 502))).toBe('github:server');
    expect(errorKind(new AppKeyError('/secret/path'))).toBe('app-key');
    expect(errorKind(new SyncDeadlineError())).toBe('deadline');
    expect(errorKind(new DbTimeoutError('x'))).toBe('db-timeout');
    expect(errorKind(new FindingsNotRecordedError())).toBe(
      'findings-not-recorded'
    );
    expect(errorKind(new RefLimitError())).toBe('ref-limit');
    const odd = new TypeError('ghs_secret token in a message');
    expect(errorKind(odd)).toBe('TypeError');
    expect(errorKind(odd)).not.toContain('secret');
    expect(errorKind('a string')).toBe('unknown');
    expect(errorKind(null)).toBe('unknown');
  });

  it('only a failure that passes by itself is transient', () => {
    for (const kind of [
      'timeout',
      'network',
      'server',
      'rate-limited',
    ] as const)
      expect(isTransient(new GithubApiError(kind))).toBe(true);
    for (const kind of [
      'not-found',
      'forbidden',
      'unauthorized',
      'too-large',
      'bad-response',
      'redirect',
      'not-allowed',
    ] as const)
      expect(isTransient(new GithubApiError(kind))).toBe(false);
    for (const error of [
      new AppKeyError('x'),
      new SyncDeadlineError(),
      new DbTimeoutError('x'),
      new FindingsNotRecordedError(),
    ])
      expect(isTransient(error)).toBe(true);
    expect(isTransient(new RefLimitError())).toBe(false);
    expect(isTransient(new Error('x'))).toBe(false);
  });
});

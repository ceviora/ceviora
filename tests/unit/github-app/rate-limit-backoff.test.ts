import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorOfResponse, GithubApiError } from '@/app/lib/github-app/client';
import {
  INSTALLATION_RETRY_MS,
  RateLimitGate,
} from '@/app/lib/github-app/rate-limit';

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const MIN = 60_000;
const secondary = (retryAfterMs?: number) =>
  new GithubApiError('rate-limited', 403, {
    limit: 'secondary',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
const primary = (retryAfterMs: number) =>
  new GithubApiError('rate-limited', 403, { limit: 'primary', retryAfterMs });

describe('backing off when the secondary limit repeats', () => {
  let at: number;
  const now = () => new Date(at);
  beforeEach(() => {
    at = 1_000_000;
    error.mockClear();
  });

  /** Records a secondary limit and returns how long the App is paused for. */
  const hit = (gate: RateLimitGate, retryAfterMs?: number) => {
    const before = at;
    gate.record(1n, secondary(retryAfterMs));
    let lo = 0;
    let hi = 2 * 60 * MIN;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      at = before + mid;
      if (gate.allBlocked()) lo = mid + 1;
      else hi = mid;
    }
    at = before;
    return lo;
  };
  /** Waits out the pause, then `gap` more. */
  const next = (gate: RateLimitGate, pause: number, gap: number) => {
    at += pause + gap;
    return gate;
  };

  it('keeps the first wait as GitHub asked, and doubles from the second: 60 s x 2^(n-1)', () => {
    const gate = new RateLimitGate(now);
    const waits: number[] = [];
    let pause = hit(gate);
    waits.push(pause);
    for (let n = 2; n <= 5; n++) {
      next(gate, pause, 1000);
      pause = hit(gate);
      waits.push(pause);
    }
    expect(waits).toEqual([MIN, 2 * MIN, 4 * MIN, 8 * MIN, 16 * MIN]);
  });

  it("takes the longer of GitHub's wait and the backoff", () => {
    const gate = new RateLimitGate(now);
    let pause = hit(gate, 30 * 60_000);
    expect(pause).toBe(30 * MIN);
    next(gate, pause, 0);
    pause = hit(gate, 30 * 60_000); // backoff is 2 min
    expect(pause).toBe(30 * MIN);
    next(gate, pause, 0);
    pause = hit(gate, 1000); // 3rd: 4 min beats 1 s
    expect(pause).toBe(4 * MIN);
  });

  it('is capped at 60 minutes', () => {
    const gate = new RateLimitGate(now);
    let pause = 0;
    const waits: number[] = [];
    for (let n = 1; n <= 12; n++) {
      pause = hit(gate);
      waits.push(pause);
      next(gate, pause, 0);
    }
    expect(waits[6]).toBe(60 * MIN); // 60 s x 2^6 = 64 min, capped
    expect(Math.max(...waits)).toBe(60 * MIN);
    expect(waits.slice(6).every(w => w === 60 * MIN)).toBe(true);
  });

  it('counts the retry of a marked repository (10 minutes after the pause) as a repeat', () => {
    const gate = new RateLimitGate(now);
    const pause = hit(gate);
    next(gate, pause, 10 * MIN + 30_000);
    expect(hit(gate)).toBe(2 * MIN);
  });

  it('counts a limit exactly 15 minutes after the pause ended as a repeat, and 15 minutes and 1 ms as a new start', () => {
    const edge = new RateLimitGate(now);
    let pause = hit(edge);
    next(edge, pause, 15 * MIN);
    expect(hit(edge)).toBe(2 * MIN);

    const late = new RateLimitGate(now);
    pause = hit(late);
    next(late, pause, 15 * MIN + 1);
    expect(hit(late)).toBe(MIN);
    // and the count started again: the next one doubles
    next(late, MIN, 1000);
    expect(hit(late)).toBe(2 * MIN);
  });

  it('does not count a failure that comes while the pause is still on (requests already in flight)', () => {
    const gate = new RateLimitGate(now);
    const pause = hit(gate);
    at += 1000;
    gate.record(2n, secondary());
    gate.record(3n, secondary());
    next(gate, pause, 2000); // past the pause those two stretched by a second
    expect(hit(gate)).toBe(2 * MIN);
  });

  it('logs an error once when the 5th in a row is reached, with the count and the wait only, and again after a reset', () => {
    const gate = new RateLimitGate(now);
    let pause = 0;
    for (let n = 1; n <= 8; n++) {
      pause = hit(gate);
      if (n === 4) expect(error).not.toHaveBeenCalled();
      next(gate, pause, 0);
    }
    expect(error).toHaveBeenCalledTimes(1);
    const [message, context] = error.mock.calls[0] as [string, unknown];
    expect(typeof message).toBe('string');
    expect(context).toEqual({ metadata: { count: 5, waitMs: 16 * MIN } });

    at += 20 * MIN; // quiet for longer than 15 minutes
    for (let n = 1; n <= 5; n++) {
      pause = hit(gate);
      next(gate, pause, 0);
    }
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('never stops for good: at the cap it keeps pausing for an hour at a time', () => {
    const gate = new RateLimitGate(now);
    let pause = 0;
    for (let n = 1; n <= 30; n++) {
      pause = hit(gate);
      next(gate, pause, 0);
    }
    expect(pause).toBe(60 * MIN);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('leaves a primary limit alone: no doubling and no effect on the count', () => {
    const gate = new RateLimitGate(now);
    for (let i = 0; i < 6; i++) {
      gate.record(9n, primary(5000));
      at += 6000;
    }
    expect(gate.isBlocked(9n)).toBe(false);
    gate.record(9n, primary(5000));
    at += 4000;
    expect(gate.isBlocked(9n)).toBe(true);
    at += 2000;
    expect(gate.isBlocked(9n)).toBe(false);
    expect(error).not.toHaveBeenCalled();
    expect(hit(gate)).toBe(MIN);
  });
});

describe('the installations a primary limit holds', () => {
  it('lists only those paused now, as strings, and drops the ones that have expired', () => {
    let at = 5_000_000;
    const gate = new RateLimitGate(() => new Date(at));
    expect(gate.blockedInstallations()).toEqual([]);
    gate.record(7n, primary(5000));
    gate.record('8', primary(20_000));
    gate.record(9n, secondary(20_000));
    expect(gate.blockedInstallations().sort()).toEqual(['7', '8']);
    at += 5000; // exactly at the time: no longer paused
    expect(gate.blockedInstallations()).toEqual(['8']);
    at += 15_000;
    expect(gate.blockedInstallations()).toEqual([]);
  });
});

describe('a secondary limit without retry-after', () => {
  const h = (init: Record<string, string>) => new Headers(init);
  const NOW = 1_800_000_000_000;

  it('waits at least a minute, even when x-ratelimit-reset is sooner', () => {
    const e = errorOfResponse(
      {
        status: 429,
        headers: h({ 'x-ratelimit-reset': String(NOW / 1000 + 5) }),
      },
      NOW
    );
    expect(e.limit).toBe('secondary');
    expect(e.retryAfterMs).toBe(60_000);
    expect(
      errorOfResponse({ status: 429, headers: h({}) }, NOW).retryAfterMs
    ).toBe(60_000);
  });

  it('does not wait for x-ratelimit-reset (the primary budget), and keeps a retry-after that GitHub gave as it is', () => {
    expect(
      errorOfResponse(
        {
          status: 429,
          headers: h({ 'x-ratelimit-reset': String(NOW / 1000 + 600) }),
        },
        NOW
      ).retryAfterMs
    ).toBe(60_000);
    expect(
      errorOfResponse({ status: 403, headers: h({ 'retry-after': '5' }) }, NOW)
        .retryAfterMs
    ).toBe(5000);
  });

  it('does not touch a primary limit', () => {
    const e = errorOfResponse(
      {
        status: 403,
        headers: h({
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW / 1000 + 5),
        }),
      },
      NOW
    );
    expect(e.limit).toBe('primary');
    expect(e.retryAfterMs).toBe(5000);
  });
});

describe('the installations that wait out a failed check', () => {
  it('lists those deferred now, and drops the ones whose time has passed', () => {
    let at = 9_000_000;
    const gate = new RateLimitGate(() => new Date(at));
    expect(gate.deferredInstallations()).toEqual([]);
    gate.deferInstallation('a');
    at += 60_000;
    gate.deferInstallation('b');
    expect(gate.deferredInstallations().sort()).toEqual(['a', 'b']);
    at += INSTALLATION_RETRY_MS - 60_000;
    expect(gate.deferredInstallations()).toEqual(['b']);
    at += 60_000;
    expect(gate.deferredInstallations()).toEqual([]);
  });
});

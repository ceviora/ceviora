import { describe, expect, it } from 'vitest';
import { errorOfResponse } from '@/app/lib/github-app/client';
import { FAILING_MAX, RateLimitGate } from '@/app/lib/github-app/rate-limit';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const SECOND = 1000;

const emptyBudget = (retryAfter: string) =>
  errorOfResponse(
    {
      status: 403,
      headers: new Headers({
        'retry-after': retryAfter,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String((NOW + 50 * MINUTE) / 1000),
      }),
    },
    NOW
  );

describe('the gate on an empty budget whose retry-after cannot be used', () => {
  it.each(['soon', '', '0'])(
    'holds only that installation until the reset (retry-after %j)',
    after => {
      let at = NOW;
      const gate = new RateLimitGate(() => new Date(at));
      gate.record(1001n, emptyBudget(after));
      expect(gate.allBlocked()).toBe(false);
      expect(gate.isBlocked(1001n)).toBe(true);
      expect(gate.isBlocked(1002n)).toBe(false);
      at = NOW + 49 * MINUTE;
      expect(gate.isBlocked(1001n)).toBe(true);
      at = NOW + 50 * MINUTE + 1;
      expect(gate.isBlocked(1001n)).toBe(false);
    }
  );

  it('pauses the App for a usable retry-after and the installation until the reset', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, emptyBudget('120'));
    expect(gate.allBlocked()).toBe(true);
    at = NOW + 119 * SECOND;
    expect(gate.allBlocked()).toBe(true);
    at = NOW + 121 * SECOND;
    expect(gate.allBlocked()).toBe(false);
    expect(gate.isBlocked(1001n)).toBe(true);
    expect(gate.isBlocked(1002n)).toBe(false);
    at = NOW + 49 * MINUTE;
    expect(gate.isBlocked(1001n)).toBe(true);
    at = NOW + 50 * MINUTE + 1;
    expect(gate.isBlocked(1001n)).toBe(false);
  });
});

describe('the gate on an empty budget of the App JWT', () => {
  it('pauses the whole App until the reset', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(
      1001n,
      errorOfResponse(
        {
          status: 403,
          headers: new Headers({
            'retry-after': '0',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String((NOW + 50 * MINUTE) / 1000),
          }),
        },
        NOW,
        undefined,
        'app'
      )
    );
    expect(gate.allBlocked()).toBe(true);
    at = NOW + 49 * MINUTE;
    expect(gate.allBlocked()).toBe(true);
    expect(gate.isBlocked(1002n)).toBe(true);
    at = NOW + 50 * MINUTE + 1;
    expect(gate.allBlocked()).toBe(false);
  });
});

describe('repeated empty budgets of the App JWT', () => {
  it('wait for the reset each time, without the growing wait of repeated secondary limits', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    const empty = () =>
      errorOfResponse(
        {
          status: 403,
          headers: new Headers({
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String((at + 2 * MINUTE) / 1000),
          }),
        },
        at,
        undefined,
        'app'
      );
    for (let round = 0; round < 4; round++) {
      gate.record(1001n, empty());
      at += 2 * MINUTE - SECOND;
      expect(gate.allBlocked()).toBe(true);
      at += 2 * SECOND;
      expect(gate.allBlocked()).toBe(false);
    }
  });
});

describe('the installations that keep failing', () => {
  it('are listed oldest failure first, a new failure moves one to the end, and a success removes it', () => {
    const gate = new RateLimitGate(() => new Date(NOW));
    gate.installationFailed('a');
    gate.installationFailed('b');
    gate.installationFailed('a');
    expect(gate.failingInstallations()).toEqual(['b', 'a']);
    gate.installationSucceeded('b');
    expect(gate.failingInstallations()).toEqual(['a']);
    gate.installationSucceeded('unknown');
    expect(gate.failingInstallations()).toEqual(['a']);
  });

  it('also wait out the pause after a failure', () => {
    const gate = new RateLimitGate(() => new Date(NOW));
    gate.installationFailed('a');
    expect(gate.isDeferred('a')).toBe(true);
  });

  it('remember at most FAILING_MAX, dropping the oldest', () => {
    const gate = new RateLimitGate(() => new Date(NOW));
    for (let i = 0; i < FAILING_MAX + 3; i++) gate.installationFailed(`i${i}`);
    const kept = gate.failingInstallations();
    expect(kept).toHaveLength(FAILING_MAX);
    expect(kept[0]).toBe('i3');
    expect(kept.at(-1)).toBe(`i${FAILING_MAX + 2}`);
    gate.installationFailed('i3');
    expect(gate.failingInstallations()).toHaveLength(FAILING_MAX);
    expect(gate.failingInstallations().at(-1)).toBe('i3');
  });
});

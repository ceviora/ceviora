import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const errorLog = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: errorLog, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { errorOfResponse, GithubClient } from '@/app/lib/github-app/client';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const SECOND = 1000;

const emptyBudget = (
  limit: 'app' | undefined,
  resetInMs: number,
  retryAfter?: string
) =>
  errorOfResponse(
    {
      status: 403,
      headers: new Headers({
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String((NOW + resetInMs) / 1000),
        ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
      }),
    },
    NOW,
    undefined,
    limit
  );
const secondary = (retryAfter: string) =>
  errorOfResponse(
    {
      status: 403,
      headers: new Headers({
        'retry-after': retryAfter,
        'x-ratelimit-remaining': '4000',
      }),
    },
    NOW
  );

beforeEach(() => errorLog.mockClear());
afterEach(() => vi.restoreAllMocks());

describe('the credential kind reaches the limit decision through GithubClient', () => {
  const emptyAnswer = () =>
    new Response('{}', {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String((NOW + 50 * MINUTE) / 1000),
      },
    });
  const client = () =>
    new GithubClient({
      fetchImpl: vi.fn(async () => emptyAnswer()) as unknown as typeof fetch,
      timeoutMs: 500,
      now: () => NOW,
    });

  it('is the App limit for the installation check made with the App JWT', async () => {
    const error = await client()
      .getInstallation('jwt', 1001n)
      .catch(e => e);
    expect(error).toMatchObject({ kind: 'rate-limited', limit: 'app' });
    expect(error.retryAfterMs).toBe(50 * MINUTE);
  });

  it('is the App limit for the token request made with the App JWT', async () => {
    const error = await client()
      .createInstallationToken('jwt', 1001n, { contents: false })
      .catch(e => e);
    expect(error).toMatchObject({ kind: 'rate-limited', limit: 'app' });
  });

  it('is a primary limit for a request made with an installation token', async () => {
    const error = await client()
      .getRepository('ghs_token', 77n)
      .catch(e => e);
    expect(error).toMatchObject({ kind: 'rate-limited', limit: 'primary' });
  });
});

describe('the gate on an empty budget of the App', () => {
  it('logs the kind and the wait once, and not again until the pause is over', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, emptyBudget('app', 50 * MINUTE));
    expect(gate.allBlocked()).toBe(true);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]![1]).toEqual({
      metadata: { limit: 'app', waitMs: 50 * MINUTE },
    });
    // requests that were already in flight come back with the same limit
    at = NOW + 2 * SECOND;
    gate.record(1002n, emptyBudget('app', 50 * MINUTE));
    expect(errorLog).toHaveBeenCalledTimes(1);
    // after the pause, a new one is logged
    at = NOW + 51 * MINUTE;
    expect(gate.allBlocked()).toBe(false);
    gate.record(1001n, emptyBudget('app', 50 * MINUTE));
    expect(errorLog).toHaveBeenCalledTimes(2);
  });

  it('does not log a primary limit', () => {
    const gate = new RateLimitGate(() => new Date(NOW));
    const primary = errorOfResponse(
      {
        status: 403,
        headers: new Headers({
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String((NOW + 5 * MINUTE) / 1000),
        }),
      },
      NOW
    );
    gate.record(1001n, primary);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('does not count its pause in the streak of secondary limits', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, secondary('60'));
    // the second limit comes 90 s after the first started: an App pause of 50 minutes
    at = NOW + 90 * SECOND;
    gate.record(1001n, emptyBudget('app', 50 * MINUTE));
    // the pause is over; 5 minutes later a secondary limit is a new start, not a repeat
    at = NOW + 90 * SECOND + 55 * MINUTE;
    expect(gate.allBlocked()).toBe(false);
    gate.record(1001n, secondary('60'));
    at += 59 * SECOND;
    expect(gate.allBlocked()).toBe(true);
    at += 2 * SECOND;
    expect(gate.allBlocked()).toBe(false);
  });

  it('still counts a secondary limit within 15 minutes of the last secondary pause as a repeat', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, secondary('60'));
    at = NOW + 61 * SECOND + 5 * MINUTE;
    gate.record(1001n, secondary('60'));
    // the second in a row waits 120 s
    at += 119 * SECOND;
    expect(gate.allBlocked()).toBe(true);
    at += 2 * SECOND;
    expect(gate.allBlocked()).toBe(false);
  });

  it('logs an App limit that comes while a secondary pause is on', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, secondary('60'));
    at = NOW + SECOND;
    gate.record(1001n, emptyBudget('app', 50 * MINUTE));
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]![1]).toEqual({
      metadata: { limit: 'app', waitMs: 50 * MINUTE },
    });
    expect(gate.allBlocked()).toBe(true);
  });

  it('counts an App limit with a usable retry-after in the secondary streak', () => {
    let at = NOW;
    const gate = new RateLimitGate(() => new Date(at));
    gate.record(1001n, secondary('60'));
    // 5 minutes after the first pause: the App's JWT is refused with a retry-after of 10 minutes (the 2nd in a row)
    at = NOW + 60 * SECOND + 5 * MINUTE;
    const error = emptyBudget('app', 5 * MINUTE, '600');
    expect(error.alsoSecondary).toBe(true);
    gate.record(1001n, error);
    at += 600 * SECOND + 1;
    expect(gate.allBlocked()).toBe(false);
    // 5 minutes after that pause: the 3rd in a row waits 240 s, not 60 s
    at += 5 * MINUTE;
    gate.record(1001n, secondary('60'));
    at += 239 * SECOND;
    expect(gate.allBlocked()).toBe(true);
    at += 2 * SECOND;
    expect(gate.allBlocked()).toBe(false);
  });

  it('does not mark an App limit without a usable retry-after', () => {
    for (const after of [undefined, '', '0', 'soon'])
      expect(
        emptyBudget('app', 5 * MINUTE, after).alsoSecondary
      ).toBeUndefined();
  });
});

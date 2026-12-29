import { describe, expect, it } from 'vitest';
import { errorOfResponse } from '@/app/lib/github-app/client';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const resetIn = (ms: number) => String((NOW + ms) / 1000);

const respond = (status: number, headers: Record<string, string>) =>
  errorOfResponse({ status, headers: new Headers(headers) }, NOW);

describe('an empty budget whose retry-after cannot be used (the primary limit of that installation)', () => {
  it.each(['soon', '', '0'])(
    'waits for the reset 50 minutes away when retry-after is %j',
    after => {
      const error = respond(403, {
        'retry-after': after,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': resetIn(50 * MINUTE),
      });
      expect(error).toMatchObject({ kind: 'rate-limited', limit: 'primary' });
      expect(error.retryAfterMs).toBe(50 * MINUTE);
    }
  );

  it('waits for the reset on a 429 as well', () => {
    const error = respond(429, {
      'retry-after': 'soon',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(20 * MINUTE),
    });
    expect(error.limit).toBe('primary');
    expect(error.retryAfterMs).toBe(20 * MINUTE);
  });

  it('waits at least a minute when the reset is nearer or already past', () => {
    const near = respond(403, {
      'retry-after': 'soon',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(5_000),
    });
    const past = respond(403, {
      'retry-after': '0',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(-5 * MINUTE),
    });
    expect(near.retryAfterMs).toBe(MINUTE);
    expect(past.retryAfterMs).toBe(MINUTE);
  });

  it('waits a minute when the reset is missing or not a number', () => {
    for (const reset of [undefined, 'later']) {
      const headers: Record<string, string> = {
        'retry-after': 'soon',
        'x-ratelimit-remaining': '0',
      };
      if (reset) headers['x-ratelimit-reset'] = reset;
      expect(respond(403, headers).retryAfterMs).toBe(MINUTE);
    }
  });

  it('rounds a reset more than an hour away down to an hour', () => {
    const error = respond(403, {
      'retry-after': '',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(5 * 60 * MINUTE),
    });
    expect(error.retryAfterMs).toBe(60 * MINUTE);
  });
});

describe('a secondary limit that still has budget', () => {
  it.each(['soon', '', '0'])(
    'waits a minute when retry-after is %j, whatever the reset says',
    after => {
      const error = respond(403, {
        'retry-after': after,
        'x-ratelimit-remaining': '4990',
        'x-ratelimit-reset': resetIn(50 * MINUTE),
      });
      expect(error.limit).toBe('secondary');
      expect(error.retryAfterMs).toBe(MINUTE);
    }
  );

  // Both of GitHub's rules apply: the App waits for the retry-after, the installation until the reset as well
  it('keeps a usable retry-after as a secondary limit and holds the installation until the reset too', () => {
    const error = respond(403, {
      'retry-after': '120',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(50 * MINUTE),
    });
    expect(error.limit).toBe('secondary');
    expect(error.retryAfterMs).toBe(120_000);
    expect(error.installationWaitMs).toBe(50 * MINUTE);
  });

  it('holds the installation for the retry-after when that is longer than the reset', () => {
    const error = respond(429, {
      'retry-after': '1800',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(5 * MINUTE),
    });
    expect(error.retryAfterMs).toBe(30 * MINUTE);
    expect(error.installationWaitMs).toBe(30 * MINUTE);
  });

  it('holds no installation when the budget is not empty', () => {
    const error = respond(403, {
      'retry-after': '120',
      'x-ratelimit-remaining': '4990',
      'x-ratelimit-reset': resetIn(50 * MINUTE),
    });
    expect(error.limit).toBe('secondary');
    expect(error.installationWaitMs).toBeUndefined();
  });
});

describe('an empty budget in the answer to a request made with the App JWT', () => {
  const asApp = (headers: Record<string, string>) =>
    errorOfResponse(
      { status: 403, headers: new Headers(headers) },
      NOW,
      undefined,
      'app'
    );

  it.each(['soon', '', '0', undefined])(
    'is the budget of the whole App, until the reset (retry-after %j)',
    after => {
      const headers: Record<string, string> = {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': resetIn(50 * MINUTE),
      };
      if (after !== undefined) headers['retry-after'] = after;
      const error = asApp(headers);
      expect(error).toMatchObject({ kind: 'rate-limited', limit: 'app' });
      expect(error.retryAfterMs).toBe(50 * MINUTE);
    }
  );

  it('rounds the reset to an hour at most', () => {
    const error = asApp({
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn(5 * 60 * MINUTE),
    });
    expect(error.retryAfterMs).toBe(60 * MINUTE);
  });

  it('is a secondary limit when the budget is not empty', () => {
    expect(
      asApp({ 'retry-after': '30', 'x-ratelimit-remaining': '9' }).limit
    ).toBe('secondary');
  });
});

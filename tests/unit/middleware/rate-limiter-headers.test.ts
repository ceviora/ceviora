// @vitest-environment node
/**
 * rateLimiter.ts answers with real rate limit headers (no Redis: the in-memory counter, Date faked). The refresh path
 * needs no cookie here: rateLimiter() is called directly, the precheck of the route is not involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

const PATH = '/api/auth/refresh';
const T0 = Date.parse('2030-01-01T00:00:00.000Z');

const request = () =>
  new NextRequest(`http://localhost:33000${PATH}`, {
    method: 'POST',
    headers: { 'x-ceviora-client-ip': '203.0.113.50' },
  });

describe('rateLimiter response headers', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', '');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('sets limit, remaining, reset and policy on a request that passes, and counts the refusals with the retry time', async () => {
    const { rateLimiter } =
      await import('@/app/api/_lib/middleware/rateLimiter');

    const first = request();
    expect(await rateLimiter(first)).toBeNull();
    expect(first.headers.get('X-RateLimit-Limit')).toBe('30');
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('29');
    expect(first.headers.get('X-RateLimit-Reset')).toBe(
      new Date(T0 + 60_000).toISOString()
    );
    expect(first.headers.get('X-RateLimit-Policy')).toBe('anonymous');

    // a request later in the same window keeps the window's fixed end
    vi.setSystemTime(T0 + 1_000);
    const second = request();
    expect(await rateLimiter(second)).toBeNull();
    expect(second.headers.get('X-RateLimit-Remaining')).toBe('28');
    expect(second.headers.get('X-RateLimit-Reset')).toBe(
      new Date(T0 + 60_000).toISOString()
    );

    for (let i = 3; i <= 30; i++)
      expect(await rateLimiter(request())).toBeNull();

    // 29.3 seconds left: rounded up to 30 (round and floor would give 29)
    vi.setSystemTime(T0 + 30_700);
    for (const n of [31, 32]) {
      const refused = await rateLimiter(request());
      expect(refused?.status, `request ${n}`).toBe(429);
      expect(refused?.headers.get('X-RateLimit-Limit')).toBe('30');
      expect(refused?.headers.get('X-RateLimit-Remaining')).toBe('0');
      expect(refused?.headers.get('X-RateLimit-Reset')).toBe(
        new Date(T0 + 60_000).toISOString()
      );
      expect(refused?.headers.get('X-RateLimit-Policy')).toBe('anonymous');
      expect(refused?.headers.get('Retry-After')).toBe('30');
      expect((await refused?.json()).retryAfter).toBe(30);
    }

    // after the window (1 ms past its end) the address counts from zero again. The instant of the end itself is not
    // pinned on purpose: today it is still refused with a Retry-After of 0, which a later change may well fix
    vi.setSystemTime(T0 + 60_001);
    const again = request();
    expect(await rateLimiter(again)).toBeNull();
    expect(again.headers.get('X-RateLimit-Remaining')).toBe('29');
  });
});

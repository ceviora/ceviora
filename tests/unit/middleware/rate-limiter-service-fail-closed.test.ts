/**
 * `rateLimiterService.check` fails closed (TPA-1): when the check itself throws (not Redis, which falls back to memory),
 * the request is refused with a Retry-After of 5 seconds instead of being let through uncounted. The 429 builder
 * `rateLimitedResponse` keeps Retry-After at 1 second or more.
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('REDIS_URL', '');

const ip = vi.hoisted(() => ({ fail: false }));
vi.mock('@/lib/client-ip', async importOriginal => {
  const real = await importOriginal<typeof import('@/lib/client-ip')>();
  return {
    ...real,
    getClientIp: (req: Parameters<typeof real.getClientIp>[0]) => {
      if (ip.fail) throw new Error('client ip failed');
      return real.getClientIp(req);
    },
  };
});

const req = () => new NextRequest('http://localhost:33000/api/x/fail-closed');

describe('rateLimiterService.check fails closed', () => {
  it('a check that throws refuses the request with retryAfter 5', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const opts = { limit: 10, window: '1m', userId: 'u1' };
    expect(await rateLimiterService.check(req(), opts)).toEqual({
      success: true,
    });
    ip.fail = true;
    try {
      expect(await rateLimiterService.check(req(), opts)).toEqual({
        success: false,
        retryAfter: 5,
        failed: true,
      });
    } finally {
      ip.fail = false;
    }
  });
});

describe('rateLimitedResponse', () => {
  it.each([
    [42, 60, '42'],
    [0, 60, '1'],
    [-3, 60, '1'],
    [undefined, 60, '60'],
    [undefined, 1, '1'],
  ])(
    'retryAfter %s with fallback %s is Retry-After %s',
    async (after, fallback, header) => {
      const { rateLimitedResponse } =
        await import('@/app/api/_lib/middleware/rate-limited-response');
      const res = rateLimitedResponse('slow down', after, fallback);
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe(header);
      expect(await res.json()).toEqual({ error: 'slow down' });
    }
  );
});

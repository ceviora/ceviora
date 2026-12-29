/**
 * rateLimiterService.check (used by /api/auth/login and the management API): keyPath, userId and the window. The real
 * limiter runs in memory (REDIS_URL is unset).
 */
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const hoisted = vi.hoisted(() => {
  const saved = process.env['REDIS_URL'];
  delete process.env['REDIS_URL']; // the in-memory limiter
  return { saved };
});

afterAll(() => {
  if (hoisted.saved !== undefined) process.env['REDIS_URL'] = hoisted.saved;
});

describe('rateLimiterService.check keys', () => {
  const req = (path: string, ua = 'a') =>
    new NextRequest(`http://localhost:3000${path}`, {
      headers: { 'user-agent': ua },
    });

  it('keyPath: another id of the same template is the same counter', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const opts = {
      limit: 2,
      window: '1m',
      keyPath: '/api/x/[id]/unit-keypath',
    };
    expect(
      (await rateLimiterService.check(req('/api/x/1/unit-keypath'), opts))
        .success
    ).toBe(true);
    expect(
      (await rateLimiterService.check(req('/api/x/2/unit-keypath'), opts))
        .success
    ).toBe(true);
    expect(
      (await rateLimiterService.check(req('/api/x/3/unit-keypath'), opts))
        .success
    ).toBe(false);
  });

  it('userId: the counter is per user, whatever the address or the id', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const base = {
      limit: 1,
      window: '1m',
      keyPath: '/api/x/[id]/unit-userid',
    };
    const a = { ...base, userId: 'unit-user-a' };
    expect(
      (await rateLimiterService.check(req('/api/x/1/unit-userid', 'u1'), a))
        .success
    ).toBe(true);
    expect(
      (await rateLimiterService.check(req('/api/x/2/unit-userid', 'u2'), a))
        .success
    ).toBe(false);
    expect(
      (
        await rateLimiterService.check(req('/api/x/3/unit-userid'), {
          ...base,
          userId: 'unit-user-b',
        })
      ).success
    ).toBe(true);
  });

  it('without either option the pathname is still the key (behaviour unchanged)', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    const opts = { limit: 1, window: '1m' };
    expect(
      (await rateLimiterService.check(req('/api/x/unit-plain-a'), opts)).success
    ).toBe(true);
    expect(
      (await rateLimiterService.check(req('/api/x/unit-plain-a'), opts)).success
    ).toBe(false);
    expect(
      (await rateLimiterService.check(req('/api/x/unit-plain-b'), opts)).success
    ).toBe(true);
  });
});

describe('rateLimiterService.check window', () => {
  const req = (path: string) => new NextRequest(`http://localhost:3000${path}`);

  afterEach(() => vi.useRealTimers());

  it('parseWindowMs reads s, m and h', async () => {
    const { parseWindowMs } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    expect(parseWindowMs('1s')).toBe(1000);
    expect(parseWindowMs('30s')).toBe(30_000);
    expect(parseWindowMs('1m')).toBe(60_000);
    expect(parseWindowMs('2h')).toBe(7_200_000);
  });

  it.each(['', '1', 's', '1x', '0s', '-1m', '1.5m', ' 1m', '1m ', '1d', 'abc'])(
    'parseWindowMs throws on %j instead of falling back to a minute',
    async window => {
      const { parseWindowMs } =
        await import('@/app/api/_lib/middleware/rateLimiter');
      expect(() => parseWindowMs(window)).toThrow(/Invalid rate limit window/);
    }
  );

  it('check rejects an unreadable window (it is not swallowed into the fail-open of the catch)', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    await expect(
      rateLimiterService.check(req('/api/x/unit-badwindow'), {
        limit: 1,
        window: 'soon',
      })
    ).rejects.toThrow(/Invalid rate limit window/);
  });

  it('a 1 second window opens again after 1 second (it used to be 60 seconds)', async () => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const opts = { limit: 1, window: '1s', keyPath: '/api/x/unit-1s' };
    expect(
      (await rateLimiterService.check(req('/api/x/a'), opts)).success
    ).toBe(true);
    expect(
      (await rateLimiterService.check(req('/api/x/a'), opts)).success
    ).toBe(false);
    vi.setSystemTime(new Date('2026-01-01T00:00:01.100Z'));
    expect(
      (await rateLimiterService.check(req('/api/x/a'), opts)).success
    ).toBe(true);
  });
});

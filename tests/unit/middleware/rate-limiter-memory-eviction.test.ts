// @vitest-environment node
/**
 * rateLimiter.ts without Redis: the in-memory store has a size limit. At the limit the oldest tenth is removed (and
 * logged), and the periodic cleanup drops expired windows and warns near the limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

markClientIpHeadersTrusted();

const { log } = vi.hoisted(() => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger: log }));

const request = () =>
  new NextRequest('http://localhost:33000/api/other', {
    headers: { 'x-ceviora-client-ip': '203.0.113.7' },
  });

const MAX = 10_000;

describe('rateLimiter.ts in-memory store limit', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv('REDIS_URL', '');
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const LIMIT = 2;
  const check = async (keyPath: string, window = '1m') => {
    const { rateLimiterService } =
      await import('@/app/api/_lib/middleware/rateLimiter');
    return rateLimiterService.check(request(), {
      limit: LIMIT,
      window,
      keyPath,
    });
  };
  /** One check for each of `fill/<from>` .. `fill/<to - 1>`: a window with a count of 1 each. */
  const fill = async (from: number, to: number, window = '1m') => {
    for (let i = from; i < to; i++) await check(`/fill/${i}`, window);
  };

  it('removes the oldest tenth when the store is full: those keys start a new window, the others keep their count', async () => {
    await fill(0, MAX / 2); // the older half
    await vi.advanceTimersByTimeAsync(1000);
    await fill(MAX / 2, MAX); // the newer half
    expect(log.warn).not.toHaveBeenCalled();

    // The store is full: this check removes the 1000 oldest windows (/fill/0 .. /fill/999) first
    expect((await check('/one-more')).success).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      'Memory store size limit reached, cleaned old entries',
      expect.objectContaining({
        removedCount: MAX / 10,
        remainingSize: MAX - MAX / 10,
      })
    );

    // A removed key is counted from zero again: the whole limit passes
    for (let n = 0; n < LIMIT; n++)
      expect((await check('/fill/0')).success, `removed, check ${n + 1}`).toBe(
        true
      );
    expect((await check('/fill/0')).success).toBe(false);

    // A key that stayed (the newest) keeps its count of 1: one more passes, then it is refused
    expect((await check(`/fill/${MAX - 1}`)).success).toBe(true);
    expect((await check(`/fill/${MAX - 1}`)).success).toBe(false);
    // so does the first key that was not removed
    expect((await check('/fill/1000')).success).toBe(true);
    expect((await check('/fill/1000')).success).toBe(false);
  });

  it('removes the windows that end first, not the ones that came first (a short window added later goes first)', async () => {
    await fill(0, MAX * 0.9, '2m'); // ends later
    await fill(MAX * 0.9, MAX, '1m'); // added afterwards, ends earlier

    expect((await check('/one-more')).success).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      'Memory store size limit reached, cleaned old entries',
      expect.objectContaining({ removedCount: MAX / 10 })
    );

    // /fill/9999 was removed: a new window, the whole limit passes, then it is refused
    for (let n = 0; n < LIMIT; n++)
      expect((await check(`/fill/${MAX - 1}`)).success).toBe(true);
    expect((await check(`/fill/${MAX - 1}`)).success).toBe(false);
    // /fill/0 stayed with its count of 1: one more passes, then it is refused
    expect((await check('/fill/0')).success).toBe(true);
    expect((await check('/fill/0')).success).toBe(false);
  });

  it('the periodic cleanup drops expired windows and warns when the store is nearly full', async () => {
    await fill(0, MAX * 0.8 + 1, '2m');
    await vi.advanceTimersByTimeAsync(60_000); // not expired yet: nothing dropped, a warning near the limit
    expect(log.warn).toHaveBeenCalledWith(
      'Memory store approaching size limit',
      expect.objectContaining({ maxSize: MAX })
    );

    await vi.advanceTimersByTimeAsync(120_000); // every window has expired
    expect(log.debug).toHaveBeenCalledWith(
      'Rate limiter memory cleanup',
      expect.objectContaining({ remainingEntries: 0 })
    );
  });
});

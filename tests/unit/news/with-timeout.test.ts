/**
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withTimeout } from '@/app/lib/news/with-timeout';

afterEach(() => vi.useRealTimers());

describe('withTimeout', () => {
  it('returns the value of work that settles in time, and clears its timer', async () => {
    vi.useFakeTimers();
    await expect(
      withTimeout(Promise.resolve(7), 1000, () => new Error('late'))
    ).resolves.toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on the rejection of work that fails in time', async () => {
    await expect(
      withTimeout(
        Promise.reject(new Error('boom')),
        1000,
        () => new Error('late')
      )
    ).rejects.toThrow('boom');
  });

  it('rejects with the made error when work is too slow, and swallows its late failure', async () => {
    vi.useFakeTimers();
    let fail!: (e: Error) => void;
    const slow = new Promise<never>((_r, reject) => (fail = reject));
    const settled = expect(
      withTimeout(slow, 1000, () => new Error('too slow'))
    ).rejects.toThrow('too slow');
    await vi.advanceTimersByTimeAsync(1001);
    await settled;
    fail(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const timers = vi.hoisted(() => ({
  delay: vi.fn<(ms: number) => Promise<void>>(),
}));
vi.mock('node:timers/promises', () => ({ setTimeout: timers.delay }));

import { clockAfterRevocation } from '@/app/api/_lib/auth/revocation-wait';
import {
  isIssuedBeforeRevocation,
  msUntilNextSecondAfterRevocation,
} from '@/app/api/_lib/auth/token-revocation';

const T = Date.UTC(2026, 11, 1, 12, 0, 0); // a whole second

describe('msUntilNextSecondAfterRevocation', () => {
  it('waits until the next second when now is in the second of the cut-off', () => {
    expect(msUntilNextSecondAfterRevocation(T + 250, new Date(T + 100))).toBe(
      750
    );
    expect(msUntilNextSecondAfterRevocation(T, new Date(T + 999))).toBe(1000);
    expect(msUntilNextSecondAfterRevocation(T + 999, new Date(T))).toBe(1);
  });

  it('never waits more than one second', () => {
    for (let ms = 0; ms < 1000; ms += 37) {
      const wait = msUntilNextSecondAfterRevocation(T + ms, new Date(T));
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(1000);
    }
  });

  it('does not wait without a cut-off, for an earlier second, or for a cut-off that is further ahead', () => {
    expect(msUntilNextSecondAfterRevocation(T, null)).toBe(0);
    expect(msUntilNextSecondAfterRevocation(T, undefined)).toBe(0);
    expect(msUntilNextSecondAfterRevocation(T + 5, new Date(T - 1))).toBe(0);
    expect(msUntilNextSecondAfterRevocation(T + 5, new Date(T + 1000))).toBe(0);
  });

  it('a token signed at the end of the wait is not before the revocation', () => {
    const revokedAt = new Date(T + 400);
    const signedAt =
      T + 400 + msUntilNextSecondAfterRevocation(T + 400, revokedAt);
    expect(
      isIssuedBeforeRevocation(Math.floor(signedAt / 1000), revokedAt)
    ).toBe(false);
    expect(isIssuedBeforeRevocation(Math.floor(T / 1000), revokedAt)).toBe(
      true
    );
  });
});

describe('clockAfterRevocation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    timers.delay.mockReset();
    timers.delay.mockImplementation(async ms => {
      vi.setSystemTime(Date.now() + ms);
    });
  });
  afterEach(() => vi.useRealTimers());

  it('returns now without waiting when there is no cut-off or it is in an earlier second', async () => {
    vi.setSystemTime(T + 300);
    expect(await clockAfterRevocation(null)).toEqual({
      at: new Date(T + 300),
      waited: false,
    });
    expect(await clockAfterRevocation(new Date(T - 1))).toEqual({
      at: new Date(T + 300),
      waited: false,
    });
    expect(timers.delay).not.toHaveBeenCalled();
  });

  it('waits to the next second for a cut-off in this second, once', async () => {
    vi.setSystemTime(T + 300);
    const { at, waited } = await clockAfterRevocation(new Date(T + 100));
    expect(waited).toBe(true);
    expect(timers.delay).toHaveBeenCalledTimes(1);
    expect(timers.delay).toHaveBeenCalledWith(700);
    expect(at.getTime()).toBe(T + 1000);
  });

  it('waits again when the timer fired early, and stops after a few rounds', async () => {
    vi.setSystemTime(T + 300);
    timers.delay.mockImplementationOnce(async ms => {
      vi.setSystemTime(Date.now() + ms - 2);
    });
    const { at } = await clockAfterRevocation(new Date(T + 100));
    expect(timers.delay).toHaveBeenCalledTimes(2);
    expect(at.getTime()).toBe(T + 1000);

    timers.delay.mockReset();
    timers.delay.mockResolvedValue(undefined); // time never moves
    vi.setSystemTime(T + 300);
    await clockAfterRevocation(new Date(T + 100));
    expect(timers.delay).toHaveBeenCalledTimes(3);
  });
});

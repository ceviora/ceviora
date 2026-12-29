import { describe, expect, it } from 'vitest';
import { canSignRefreshToken } from '@/app/api/_lib/auth/refresh-decision';

// 2026-11-16T12:00:00.000Z, a whole second
const SECOND = new Date('2026-11-16T12:00:00Z').getTime();

describe('canSignRefreshToken (the rule of signRefreshToken)', () => {
  it('a whole second or more left after the second of signing can be signed', () => {
    expect(
      canSignRefreshToken(new Date(SECOND + 1000), new Date(SECOND + 5))
    ).toBe(true);
    expect(canSignRefreshToken(new Date(SECOND + 5000), new Date(SECOND))).toBe(
      true
    );
  });

  it('less than a second left after rounding the signing time down cannot', () => {
    expect(
      canSignRefreshToken(new Date(SECOND + 999), new Date(SECOND + 5))
    ).toBe(false);
    // expiry later than the signing time, yet inside the same second
    expect(
      canSignRefreshToken(new Date(SECOND + 900), new Date(SECOND + 100))
    ).toBe(false);
  });

  it('the boundary is the rounded-down second, not the signing time', () => {
    // 999 ms into the second: 1000 ms left from the rounded-down second, so signable
    expect(
      canSignRefreshToken(new Date(SECOND + 1000), new Date(SECOND + 999))
    ).toBe(true);
    expect(
      canSignRefreshToken(new Date(SECOND + 1999), new Date(SECOND + 1000))
    ).toBe(false);
  });

  it('an expiry at or before the signing time cannot', () => {
    expect(canSignRefreshToken(new Date(SECOND), new Date(SECOND))).toBe(false);
    expect(canSignRefreshToken(new Date(SECOND - 1), new Date(SECOND))).toBe(
      false
    );
  });
});

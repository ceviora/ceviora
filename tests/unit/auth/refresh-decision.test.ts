import { describe, expect, it } from 'vitest';
import {
  classifySession,
  classifyStaleJti,
} from '@/app/api/_lib/auth/refresh-decision';
import { REFRESH_RACE_WINDOW_MS } from '@/app/api/_lib/auth/session-store';

const NOW = new Date('2026-11-16T12:00:00Z');
const row = (
  over: Partial<Parameters<typeof classifySession>[0] & object> = {}
) => ({
  userId: 'u1',
  revokedAt: null,
  isActive: true,
  expiresAt: new Date(NOW.getTime() + 1000),
  ...over,
});

describe('classifySession', () => {
  it('ok for a live row of the same user', () => {
    expect(classifySession(row(), 'u1', NOW)).toBe('ok');
  });
  it.each([
    ['no row', null, 'invalid'],
    ['another user', row({ userId: 'u2' }), 'invalid'],
    ['expired exactly now', row({ expiresAt: NOW }), 'invalid'],
    [
      'expired earlier',
      row({ expiresAt: new Date(NOW.getTime() - 1) }),
      'invalid',
    ],
    ['revoked', row({ revokedAt: NOW, isActive: false }), 'revoked'],
    ['revoked but still flagged active', row({ revokedAt: NOW }), 'revoked'],
    ['inactive', row({ isActive: false }), 'revoked'],
  ] as const)('%s -> %s', (_label, session, verdict) => {
    expect(classifySession(session as never, 'u1', NOW)).toBe(verdict);
  });
  it("another user's row is 'invalid' even when revoked (it says nothing about that row)", () => {
    expect(
      classifySession(row({ userId: 'u2', revokedAt: NOW }), 'u1', NOW)
    ).toBe('invalid');
  });
});

describe('classifyStaleJti', () => {
  const rotatedAt = (msAgo: number) => new Date(NOW.getTime() - msAgo);
  const session = (over: object = {}) => ({
    token: 'N2',
    refreshToken: 'N1' as string | null,
    updatedAt: rotatedAt(1000),
    ...over,
  });

  it('the current jti is current, whenever the row was rotated', () => {
    expect(
      classifyStaleJti('N2', session({ updatedAt: rotatedAt(1e9) }), NOW)
    ).toBe('current');
  });
  it('the previous jti inside the window is raced, including at the boundary', () => {
    expect(classifyStaleJti('N1', session(), NOW)).toBe('raced');
    expect(
      classifyStaleJti(
        'N1',
        session({ updatedAt: rotatedAt(REFRESH_RACE_WINDOW_MS) }),
        NOW
      )
    ).toBe('raced');
  });
  it('the previous jti after the window is a reuse', () => {
    expect(
      classifyStaleJti(
        'N1',
        session({ updatedAt: rotatedAt(REFRESH_RACE_WINDOW_MS + 1) }),
        NOW
      )
    ).toBe('reuse');
  });
  it('any older jti is a reuse, even inside the window of the last rotation', () => {
    expect(classifyStaleJti('N0', session(), NOW)).toBe('reuse');
    expect(classifyStaleJti('', session(), NOW)).toBe('reuse');
  });
  it('a session never rotated has no previous generation: any other jti is a reuse', () => {
    expect(classifyStaleJti('N0', session({ refreshToken: null }), NOW)).toBe(
      'reuse'
    );
    // (a jti that equals a null previous must not match)
    expect(
      classifyStaleJti(null as never, session({ refreshToken: null }), NOW)
    ).toBe('reuse');
  });
});

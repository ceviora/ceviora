/**
 * Which account locks refuse the sessions a user already has. Both kinds are `users.lockedUntil`: failed logins set one
 * (anyone who knows the email address can cause it, so it must not end sessions), an operator the other. Only the
 * database is mocked; the tokens are real.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  LOCKOUT_DURATION,
  MAX_LOGIN_ATTEMPTS,
  lockRefusesSessions,
} from '@/app/api/_lib/auth/login-lock';

vi.stubEnv('JWT_SECRET', 'login-lock-test-key-0123456789abcdef0123456789');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const row = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: vi.fn(async () => row.current) } },
}));

const MINUTE = 60_000;
const now = new Date('2026-12-25T00:00:00Z');
const after = (ms: number) => new Date(now.getTime() + ms);

describe('lockRefusesSessions', () => {
  it('is false for a lock failed logins set, up to its whole duration', () => {
    for (const left of [1, 10 * MINUTE, LOCKOUT_DURATION])
      for (const count of [MAX_LOGIN_ATTEMPTS, MAX_LOGIN_ATTEMPTS + 7])
        expect(lockRefusesSessions(after(left), count, now)).toBe(false);
  });

  it('is true when more time is left than failed logins ever set, whatever the count', () => {
    for (const count of [0, MAX_LOGIN_ATTEMPTS, 1000])
      expect(lockRefusesSessions(after(LOCKOUT_DURATION + 1), count, now)).toBe(
        true
      );
  });

  it('is true below the limit of failed logins, however little time is left', () => {
    expect(lockRefusesSessions(after(1), MAX_LOGIN_ATTEMPTS - 1, now)).toBe(
      true
    );
    expect(lockRefusesSessions(after(1), 0, now)).toBe(true);
  });

  it('is true when the count is not a number', () => {
    for (const count of [undefined, null, '5', NaN])
      expect(lockRefusesSessions(after(MINUTE), count, now)).toBe(true);
  });

  it('is false once the lock has run out', () => {
    expect(lockRefusesSessions(after(0), 0, now)).toBe(false);
    expect(lockRefusesSessions(after(-1), 0, now)).toBe(false);
  });
});

describe('resolving a user with a lock', () => {
  let auth: typeof import('@/app/api/_lib/auth');
  let resolution: typeof import('@/app/api/_lib/auth/user-resolution');
  let handshake: typeof import('@/app/lib/auth/socket-handshake');
  beforeAll(async () => {
    auth = await import('@/app/api/_lib/auth');
    resolution = await import('@/app/api/_lib/auth/user-resolution');
    handshake = await import('@/app/lib/auth/socket-handshake');
  });
  afterAll(() => vi.unstubAllEnvs());

  const user = (over: Record<string, unknown>) => ({
    id: 'u1',
    email: 'u1@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: new Date(Date.now() + 10 * MINUTE),
    failedLoginAttempts: MAX_LOGIN_ATTEMPTS,
    passwordChangedAt: null,
    tokensValidAfter: null,
    ...over,
  });
  const outcome = async (over: Record<string, unknown>) => {
    row.current = user(over);
    const token = auth.signAccessToken({
      sub: 'u1',
      email: 'u1@example.invalid',
      role: 'USER',
    });
    const http = await resolution.resolveUserFromToken(token);
    const socket = await handshake.authenticateSocketToken(token);
    return [http, socket].map(r => (r.ok === true ? 'ok' : r.reason));
  };

  it('keeps the sessions of an account that failed logins locked (HTTP and Socket.IO)', async () => {
    expect(await outcome({})).toEqual(['ok', 'ok']);
  });

  it('refuses the sessions of an account an operator locked', async () => {
    const refused = ['user-locked', 'user-locked'];
    expect(await outcome({ failedLoginAttempts: 0 })).toEqual(refused);
    expect(
      await outcome({ lockedUntil: new Date(Date.now() + 60 * MINUTE) })
    ).toEqual(refused);
    expect(await outcome({ failedLoginAttempts: undefined })).toEqual(refused);
  });

  it('still refuses a deleted user and a token from before a password change', async () => {
    expect(await outcome({ deletedAt: new Date() })).toEqual([
      'user-not-found',
      'user-not-found',
    ]);
    expect(
      await outcome({ passwordChangedAt: new Date(Date.now() + 5000) })
    ).toEqual(['token-revoked', 'token-revoked']);
  });

  it('asks the database for the count', async () => {
    const { prisma } = await import('@/app/lib/prisma');
    await outcome({});
    expect(prisma.user.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ failedLoginAttempts: true }),
      })
    );
  });
});

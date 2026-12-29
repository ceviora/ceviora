/**
 * PTL-1 / SEC-1 / CRO-1: Socket.IO applies the same revocation rule as the HTTP routes, and a password change
 * disconnects the user's connected sockets. server.ts cannot be imported (it starts listening), so the rule is
 * the shared pure function plus a source check that the handshake calls it.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isIssuedBeforeRevocation,
  isIssuedInTheFuture,
} from '@/app/api/_lib/auth/token-revocation';
import { disconnectUserSockets } from '@/app/lib/auth/socket-identity';

const changedAt = new Date(1_800_000_000_500);

describe('handshake rule (shared with resolveUserFromToken)', () => {
  it('refuses a websocket token issued before the password change', () => {
    expect(isIssuedBeforeRevocation(1_799_999_000, changedAt)).toBe(true);
    expect(isIssuedBeforeRevocation(1_800_000_000, changedAt)).toBe(true);
  });
  it('accepts one issued after it, or when the password was never changed', () => {
    expect(isIssuedBeforeRevocation(1_800_000_001, changedAt)).toBe(false);
    expect(isIssuedBeforeRevocation(1_799_999_000, null)).toBe(false);
  });
  it('refuses an iat in the future', () => {
    const now = 1_800_000_000_000;
    expect(isIssuedInTheFuture(1_800_000_000 + 3600, now)).toBe(true);
    expect(isIssuedInTheFuture(1_800_000_000 + 30, now)).toBe(false);
  });
});

describe('server.ts handshake', () => {
  const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
  const resolution = readFileSync(
    resolve(__dirname, '../../../app/api/_lib/auth/user-resolution.ts'),
    'utf8'
  );
  it('resolves the user through the shared resolution, before the connection is counted', () => {
    const resolved = src.indexOf('authenticateSocketToken(token)');
    const counted = src.indexOf('incrementConnection(user.id)');
    expect(resolved).toBeGreaterThan(0);
    expect(counted).toBeGreaterThan(resolved);
  });
  it('the shared resolution checks the revocation after the user lookup and the lock check', () => {
    const lookup = resolution.indexOf('prisma.user.findUnique');
    const lock = resolution.indexOf('user.lockedUntil');
    const revoked = resolution.indexOf(
      'isIssuedBeforeRevocation(iat, user.passwordChangedAt)'
    );
    expect(lookup).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(lookup);
    expect(revoked).toBeGreaterThan(lock);
  });
  it('does not pull next/headers into the server bundle', () => {
    expect(
      readFileSync(
        resolve(__dirname, '../../../app/api/_lib/auth/token-revocation.ts'),
        'utf8'
      )
    ).not.toMatch(/next\//);
  });
});

describe('disconnectUserSockets', () => {
  it('disconnects the personal room of the user (closing the connection)', () => {
    const disconnectSockets = vi.fn();
    const inRoom = vi.fn(() => ({ disconnectSockets }));
    expect(disconnectUserSockets('u1', { in: inRoom })).toBe(true);
    expect(inRoom).toHaveBeenCalledWith('user:u1');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });
  it('is a no-op without a Socket.IO server (worker, tests) or without a user id', () => {
    expect(disconnectUserSockets('u1', undefined)).toBe(false);
    expect(disconnectUserSockets('', { in: vi.fn() })).toBe(false);
  });
  it('uses globalThis.io set by server.ts', () => {
    const disconnectSockets = vi.fn();
    (globalThis as { io?: unknown }).io = { in: () => ({ disconnectSockets }) };
    try {
      expect(disconnectUserSockets('u2')).toBe(true);
      expect(disconnectSockets).toHaveBeenCalledWith(true);
    } finally {
      delete (globalThis as { io?: unknown }).io;
    }
  });
});

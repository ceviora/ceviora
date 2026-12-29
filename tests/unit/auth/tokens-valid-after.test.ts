/**
 * PTL-4 (rest): User.tokensValidAfter ends every access / websocket token issued up to that second, through the one
 * resolution HTTP routes and the Socket.IO handshake share. Real tokens (iat fixed through `now`); only the database
 * is mocked, with one mutable user row.
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const SECRET = randomBytes(32).toString('hex');
vi.stubEnv('JWT_SECRET', SECRET);

const row = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: vi.fn(async () => row.user) } },
}));

type Auth = typeof import('@/app/api/_lib/auth');
type Resolution = typeof import('@/app/api/_lib/auth/user-resolution');
type Handshake = typeof import('@/app/lib/auth/socket-handshake');
let auth: Auth;
let resolution: Resolution;
let handshake: Handshake;

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  resolution = await import('@/app/api/_lib/auth/user-resolution');
  handshake = await import('@/app/lib/auth/socket-handshake');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

// a whole second, a little in the past: iat values below stay within the 60 s future skew either way
const T = Math.floor(Date.now() / 1000) - 600;
const at = (seconds: number) => new Date(seconds * 1000);
const claims = { sub: 'u1', email: 'u1@example.invalid', role: 'USER' };
const accessAt = (seconds: number) => auth.signAccessToken(claims, at(seconds));
const setUser = (patch: Record<string, unknown>) => {
  row.user = { ...row.user, ...patch };
};

beforeEach(() => {
  row.user = {
    id: 'u1',
    email: 'u1@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: null,
    passwordChangedAt: null,
    tokensValidAfter: null,
  };
});

describe('tokensValidAfter on access tokens', () => {
  it('rejects a token issued before it (token-revoked) and accepts one issued after', async () => {
    setUser({ tokensValidAfter: at(T) });
    expect(await resolution.resolveUserFromToken(accessAt(T - 100))).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
    expect(
      await resolution.resolveUserFromToken(accessAt(T + 1))
    ).toMatchObject({ ok: true, user: { id: 'u1' } });
  });

  it('rejects a token issued in the same second (fail closed), even when the cut-off has a fraction', async () => {
    setUser({ tokensValidAfter: new Date(T * 1000 + 900) });
    expect(await resolution.resolveUserFromToken(accessAt(T))).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('rejects a token without a numeric iat once tokensValidAfter is set, and accepts it while it is null', async () => {
    const tokenClaims = await import('@/app/api/_lib/auth/token-claims');
    const spy = vi
      .spyOn(tokenClaims, 'verifyAccessTokenClaims')
      .mockReturnValue({ sub: 'u1', email: 'u1@example.invalid' });
    try {
      expect(await resolution.resolveUserFromToken('x')).toMatchObject({
        ok: true,
      });
      setUser({ tokensValidAfter: at(T) });
      expect(await resolution.resolveUserFromToken('x')).toEqual({
        ok: false,
        reason: 'token-revoked',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('is not applied while it is null (nothing revoked)', async () => {
    expect(
      await resolution.resolveUserFromToken(accessAt(T - 100))
    ).toMatchObject({ ok: true });
  });

  it('uses the later of passwordChangedAt and tokensValidAfter', async () => {
    setUser({ passwordChangedAt: at(T + 100), tokensValidAfter: at(T) });
    expect((await resolution.resolveUserFromToken(accessAt(T + 50))).ok).toBe(
      false
    );
    expect((await resolution.resolveUserFromToken(accessAt(T + 101))).ok).toBe(
      true
    );

    setUser({ passwordChangedAt: at(T), tokensValidAfter: at(T + 100) });
    expect(await resolution.resolveUserFromToken(accessAt(T + 50))).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
    expect((await resolution.resolveUserFromToken(accessAt(T + 101))).ok).toBe(
      true
    );
  });

  it('is not applied to the refresh-side resolution (a live session keeps refreshing after another one was signed out)', async () => {
    setUser({ tokensValidAfter: at(T) });
    expect(await resolution.resolveUserById('u1', T - 100)).toMatchObject({
      ok: true,
    });
  });
});

describe('Socket.IO handshake', () => {
  it('refuses access and websocket tokens issued before tokensValidAfter, accepts later ones', async () => {
    const ws = auth.signWebSocketToken(claims); // iat = the real now
    setUser({ tokensValidAfter: new Date(Date.now() + 5_000) });
    expect(await handshake.authenticateSocketToken(ws)).toMatchObject({
      ok: false,
    });
    setUser({ tokensValidAfter: at(T) });
    expect(await handshake.authenticateSocketToken(accessAt(T))).toMatchObject({
      ok: false,
    });
    expect(
      await handshake.authenticateSocketToken(accessAt(T + 1))
    ).toMatchObject({ ok: true });
    expect(await handshake.authenticateSocketToken(ws)).toMatchObject({
      ok: true,
    });
  });

  it('the handshake goes through the shared resolution (no rule of its own)', () => {
    const src = readFileSync(
      resolve(__dirname, '../../../app/lib/auth/socket-handshake.ts'),
      'utf8'
    );
    expect(src).toContain('resolveUserFromToken');
  });
});

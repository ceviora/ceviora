/**
 * A websocket token requested with an access token that passed the check just before a sign-out must not be issued
 * after the cut-off: it carries the `iat` of that access token and never outlives it, so the handshake refuses it.
 * Real tokens and routes; the database is one mutable user row, and verifyAuth is stubbed (the check that passed).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';

const SECRET = randomBytes(32).toString('hex');
vi.stubEnv('JWT_SECRET', SECRET);

const state = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  cookie: undefined as string | undefined,
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: vi.fn(async () => state.user) } },
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name.endsWith('access_token') && state.cookie
        ? { value: state.cookie }
        : undefined,
  }),
}));
const user = { id: 'u1', sub: 'u1', email: 'u1@example.invalid', role: 'USER' };
vi.mock('@/app/api/_lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/api/_lib/auth')>()),
  verifyAuth: vi.fn(async () => user),
}));

type Auth = typeof import('@/app/api/_lib/auth');
let auth: Auth;
let POST: (r: never) => Promise<Response>;
let handshake: typeof import('@/app/lib/auth/socket-handshake');

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  ({ POST } = await import('@/app/api/auth/websocket-token/route'));
  handshake = await import('@/app/lib/auth/socket-handshake');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const T = Math.floor(Date.now() / 1000) - 300;
const at = (s: number) => new Date(s * 1000);

beforeEach(() => {
  state.user = {
    id: 'u1',
    email: 'u1@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: null,
    passwordChangedAt: null,
    tokensValidAfter: at(T),
  };
});

const request = () =>
  POST(
    new Request('http://localhost/api/auth/websocket-token', {
      method: 'POST',
    }) as never
  );

describe('POST /api/auth/websocket-token after a sign-out', () => {
  it('issues a token with the iat of the access token (at or before the cut-off) that the handshake refuses', async () => {
    const access = auth.signAccessToken(user, at(T - 5));
    state.cookie = access;
    const res = await request();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresIn: number };
    const issued = jwt.decode(body.token) as { iat: number; exp: number };
    const original = jwt.decode(access) as { iat: number; exp: number };
    expect(issued.iat).toBe(original.iat);
    expect(issued.iat).toBeLessThanOrEqual(T);
    expect(issued.exp).toBeLessThanOrEqual(original.exp);
    expect(
      Math.abs(body.expiresIn - (issued.exp - Math.floor(Date.now() / 1000)))
    ).toBeLessThanOrEqual(1); // the seconds left, not the lifetime
    expect(await handshake.authenticateSocketToken(body.token)).toMatchObject({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('a request made after the sign-out gets a token the handshake accepts, no longer than the access token', async () => {
    const access = auth.signAccessToken(user, at(T + 10));
    state.cookie = access;
    const body = (await (await request()).json()) as { token: string };
    const issued = jwt.decode(body.token) as { iat: number; exp: number };
    const original = jwt.decode(access) as { iat: number; exp: number };
    expect(issued.iat).toBe(T + 10);
    expect(issued.exp).toBeLessThanOrEqual(original.exp);
    expect(await handshake.authenticateSocketToken(body.token)).toMatchObject({
      ok: true,
    });
  });

  it('without an access token cookie (development bypass) it keeps the one-hour default', async () => {
    state.cookie = undefined;
    const body = (await (await request()).json()) as {
      token: string;
      expiresIn: number;
    };
    expect(body.expiresIn).toBe(3600);
    const issued = jwt.decode(body.token) as { iat: number; exp: number };
    expect(issued.exp - issued.iat).toBe(3600);
  });
});

describe('server.ts connection handler', () => {
  it('checks the token again after the rooms were joined, and disconnects a refused socket', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    const joined = src.indexOf('socket.join(`team:${team.id}`)');
    const rechecked = src.indexOf(
      'socketTokenRefusal(handshakeToken(socket.handshake))'
    );
    expect(joined).toBeGreaterThan(0);
    expect(rechecked).toBeGreaterThan(joined);
    expect(src.slice(rechecked, rechecked + 500)).toContain(
      'socket.disconnect(true)'
    );
  });

  it('socketTokenRefusal: refused for a revoked token, not for a valid one or an unavailable lookup', async () => {
    const old = auth.signAccessToken(user, at(T - 5));
    const fresh = auth.signAccessToken(user, at(T + 10));
    expect(await handshake.socketTokenRefusal(old)).toBe('token-revoked');
    expect(await handshake.socketTokenRefusal(fresh)).toBe(null);
    const { prisma } = await import('@/app/lib/prisma');
    vi.mocked(prisma.user.findUnique).mockRejectedValueOnce(new Error('down'));
    expect(await handshake.socketTokenRefusal(fresh)).toBe(null);
  });
});

describe('the window of the websocket token', () => {
  const MIN = 60;
  const T0 = Math.floor(Date.now() / 1000);
  const setNow = (sec: number) => vi.setSystemTime(at(sec));
  const call = async () => {
    const res = await request();
    return {
      status: res.status,
      body: (await res.json()) as {
        token?: string;
        expiresIn?: number;
        error?: string;
      },
    };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubEnv('JWT_EXPIRES_IN', '2h');
    setNow(T0);
    (state.user as Record<string, unknown>)['tokensValidAfter'] = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.stubEnv('JWT_SECRET', SECRET);
  });

  it('90 minutes into a 2-hour access token: a token the handshake accepts, no later than the access token or now + 1 hour, with the seconds left', async () => {
    const access = auth.signAccessToken(user, at(T0));
    state.cookie = access;
    setNow(T0 + 90 * MIN);
    const { status, body } = await call();
    expect(status).toBe(200);
    const issued = jwt.decode(body.token!) as { iat: number; exp: number };
    const original = jwt.decode(access) as { iat: number; exp: number };
    expect(issued.iat).toBe(original.iat);
    expect(issued.exp).toBeLessThanOrEqual(original.exp);
    expect(issued.exp).toBeLessThanOrEqual(T0 + 90 * MIN + 3600);
    expect(issued.exp).toBe(T0 + 120 * MIN);
    expect(body.expiresIn).toBe(30 * MIN);
    expect(await handshake.authenticateSocketToken(body.token)).toMatchObject({
      ok: true,
    });
  });

  it('a fresh 2-hour access token: the websocket token lasts one hour from now', async () => {
    state.cookie = auth.signAccessToken(user, at(T0));
    const { body } = await call();
    const issued = jwt.decode(body.token!) as { iat: number; exp: number };
    expect(issued.exp).toBe(T0 + 3600);
    expect(body.expiresIn).toBe(3600);
  });

  it('401 when the access token has run out (nothing that is already expired is issued)', async () => {
    state.cookie = auth.signAccessToken(user, at(T0));
    setNow(T0 + 120 * MIN);
    const { status, body } = await call();
    expect(status).toBe(401);
    expect(body.token).toBeUndefined();
  });

  it('401 when a cookie is present but yields no claims', async () => {
    state.cookie = 'not-a-jwt';
    expect((await call()).status).toBe(401);
  });
});

describe('handshakeToken', () => {
  it('prefers auth.token, then the Bearer header, else nothing (the rule the handshake always had)', async () => {
    const { handshakeToken } = await import('@/app/lib/auth/socket-handshake');
    expect(
      handshakeToken({
        auth: { token: 'a' },
        headers: { authorization: 'Bearer b' },
      })
    ).toBe('a');
    expect(
      handshakeToken({ auth: {}, headers: { authorization: 'Bearer b' } })
    ).toBe('b');
    expect(handshakeToken({ auth: {}, headers: {} })).toBeUndefined();
    expect(
      handshakeToken({ auth: { token: '' }, headers: {} })
    ).toBeUndefined();
  });

  it('a socket authenticated by the header only is not closed by the check after the join; a revoked header token is', async () => {
    const { handshakeToken, socketTokenRefusal } = handshake;
    const fresh = auth.signAccessToken(user, at(T + 10));
    const old = auth.signAccessToken(user, at(T - 5));
    const of = (token: string) => ({
      auth: {},
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await socketTokenRefusal(handshakeToken(of(fresh)))).toBeNull();
    expect(await socketTokenRefusal(handshakeToken(of(old)))).toBe(
      'token-revoked'
    );
  });

  it('server.ts reads the token only through handshakeToken (middleware and the check after the join) and keeps none in socket.data', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    expect(src.match(/handshakeToken\(socket\.handshake\)/g)).toHaveLength(2);
    expect(src).not.toMatch(/handshake\.auth\??\.\[?'?token/);
    expect(src).not.toMatch(/socket\.data\.(handshake)?[tT]oken\s*=/);
  });
});

// @vitest-environment node
/**
 * Session refresh (ADR-0027) against a real PostgreSQL: the real routes, the real Session table, real tokens. Only
 * `next/headers` is replaced (a cookie jar the test fills and reads: Next provides it per request).
 *
 *   createdb on a throwaway server, then
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39783/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/refresh.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const jar = vi.hoisted(() => ({
  incoming: new Map<string, string>(),
  written: [] as { name: string; value: string }[],
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      jar.incoming.has(name) ? { value: jar.incoming.get(name)! } : undefined,
    set: (name: string, value: string) => {
      jar.written.push({ name, value });
    },
  }),
}));
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// the HS256 key tests/setup.ts configures
const SECRET = process.env['JWT_SECRET']!;
const OTHER_SECRET = `${SECRET}-other`;

type Route = { POST: (r: NextRequest) => Promise<Response> };

describe.skipIf(!url)('POST /api/auth/refresh against PostgreSQL', () => {
  let db: PrismaClient;
  let refreshRoute: Route;
  let logoutRoute: Route & { GET: (r: NextRequest) => Promise<Response> };
  let sessionsRoute: {
    GET: (r: NextRequest) => Promise<Response>;
    DELETE: (r: NextRequest) => Promise<Response>;
  };
  let sessionRoute: {
    DELETE: (
      r: NextRequest,
      c: { params: Promise<{ sessionId: string }> }
    ) => Promise<Response>;
  };
  let auth: typeof import('@/app/api/_lib/auth');
  let store: typeof import('@/app/api/_lib/auth/session-store');
  let appPrisma: PrismaClient;

  const stamp = `${Date.now()}`;
  let userId: string;
  let email: string;
  let seq = 0;

  const SAME = { 'sec-fetch-site': 'same-origin' };
  const ip = () => `198.51.100.${(++seq % 250) + 1}`;

  /** A login: a new session row and its refresh token, through the real setAuthCookies. */
  const login = async (id = userId, mail = email) => {
    jar.written.length = 0;
    await auth.setAuthCookies({ sub: id, email: mail, role: 'USER' });
    const refresh = jar.written.find(
      w => w.name.endsWith('refresh_token') && w.value
    )!.value;
    const claims = auth.verifyRefreshSession(refresh)!;
    return { refresh, sid: claims.sid, jti: claims.jti, claims };
  };

  const refresh = async (
    token: string | null,
    headers: Record<string, string> = SAME,
    cookieName = 'refresh_token'
  ) => {
    jar.incoming.clear();
    jar.written.length = 0;
    if (token) jar.incoming.set(cookieName, token);
    const response = await refreshRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/refresh', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'x-ceviora-client-ip': ip(),
          ...headers,
        },
        body: '{}',
      })
    );
    return {
      status: response.status,
      body: await response.json(),
      setCookies: response.headers.getSetCookie(),
      written: [...jar.written],
    };
  };

  /** Both session cookies cleared (each under both names). */
  const clearsBoth = (setCookies: string[]) => {
    for (const name of ['access_token', 'refresh_token']) {
      for (const n of [name, `__Host-${name}`]) {
        expect(
          setCookies.some(c => c.startsWith(`${n}=;`) && /Max-Age=0/i.test(c)),
          n
        ).toBe(true);
      }
    }
  };

  const row = (sid: string) =>
    db.session.findUniqueOrThrow({ where: { id: sid } });
  /** A refresh-shaped token signed by hand (HS256 with the given secret, or unsigned for alg none). */
  const sign = (
    payload: Record<string, unknown>,
    over: { secret?: string; aud?: string; alg?: 'none' } = {}
  ) =>
    over.alg === 'none'
      ? `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'ceviora', aud: 'ceviora-refresh', exp: Math.floor(Date.now() / 1000) + 600, ...payload })).toString('base64url')}.`
      : jwt.sign(payload, over.secret ?? SECRET, {
          algorithm: 'HS256',
          issuer: 'ceviora',
          audience: over.aud ?? 'ceviora-refresh',
          ...('exp' in payload ? {} : { expiresIn: 600 }),
        });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    ({ prisma: appPrisma } = await import('@/app/lib/prisma'));
    auth = await import('@/app/api/_lib/auth');
    store = await import('@/app/api/_lib/auth/session-store');
    refreshRoute = await import('@/app/api/auth/refresh/route');
    logoutRoute = await import('@/app/api/auth/logout/route');
    sessionsRoute = await import('@/app/api/user/sessions/route');
    sessionRoute = await import('@/app/api/user/sessions/[sessionId]/route');
    email = `refresh-${stamp}@example.test`;
    userId = (
      await db.user.create({
        data: { email, passwordHash: 'x', name: 'refresh', role: 'ADMIN' },
      })
    ).id;
  });

  afterAll(async () => {
    if (db) {
      await db.session.deleteMany({
        where: { user: { email: { contains: `-${stamp}@` } } },
      });
      await db.user.deleteMany({
        where: { email: { contains: `-${stamp}@` } },
      });
      await db.$disconnect();
    }
  });

  beforeEach(async () => {
    await db.user.update({
      where: { id: userId },
      data: {
        deletedAt: null,
        lockedUntil: null,
        passwordChangedAt: null,
        tokensValidAfter: null,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete (globalThis as { io?: unknown }).io;
  });

  describe('login creates the session', () => {
    it('a Session row (jti in token, absolute expiry, no ip / user agent) and a refresh token with only sub, sid, jti', async () => {
      const { refresh: token, sid, jti } = await login();
      const r = await row(sid);
      expect(r).toMatchObject({
        userId,
        token: jti,
        isActive: true,
        revokedAt: null,
        ipAddress: null,
        userAgent: null,
      });
      const days = (r.expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThanOrEqual(30);
      const payload = jwt.decode(token) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(
        ['aud', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub', 'type'].sort()
      );
      expect(payload['exp'] as number).toBeLessThanOrEqual(
        Math.floor(r.expiresAt.getTime() / 1000)
      );
    });
  });

  describe('a successful refresh', () => {
    it('200, new access + refresh cookies, token rotated, the absolute expiry unchanged, exp <= expiresAt', async () => {
      const first = await login();
      const before = await row(first.sid);
      const res = await refresh(first.refresh);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(res.setCookies.filter(c => /Max-Age=0/i.test(c))).toEqual([]);
      const names = res.written.map(w => w.name).sort();
      expect(names).toEqual(['access_token', 'refresh_token']);
      const next = auth.verifyRefreshSession(
        res.written.find(w => w.name === 'refresh_token')!.value
      )!;
      expect(next.sid).toBe(first.sid);
      expect(next.jti).not.toBe(first.jti);
      expect(next.exp).toBeLessThanOrEqual(
        Math.floor(before.expiresAt.getTime() / 1000)
      );
      const after = await row(first.sid);
      expect(after.token).toBe(next.jti);
      expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
      // the new access token carries the database user
      const access = auth.verifyAccessToken(
        res.written.find(w => w.name === 'access_token')!.value
      );
      expect(access).toMatchObject({ sub: userId, email, role: 'ADMIN' });
      // and the new refresh token works once more
      expect(
        (
          await refresh(
            res.written.find(w => w.name === 'refresh_token')!.value
          )
        ).status
      ).toBe(200);
    });
  });

  describe('attack inputs in the refresh cookie (401, both cookies cleared, row untouched)', () => {
    const now = () => Math.floor(Date.now() / 1000);
    it.each([
      [
        'an access token',
        () => auth.signAccessToken({ sub: userId, email, role: 'ADMIN' }),
      ],
      [
        'a websocket token',
        () => auth.signWebSocketToken({ sub: userId, email, role: 'ADMIN' }),
      ],
      [
        'a token without type (the old shape)',
        (c: { sid: string; jti: string }) =>
          sign({ sub: userId, sid: c.sid, jti: c.jti }),
      ],
      [
        'another audience',
        (c: { sid: string; jti: string }) =>
          sign(
            { sub: userId, sid: c.sid, jti: c.jti, type: 'refresh' },
            { aud: 'ceviora-users' }
          ),
      ],
      [
        'another key',
        (c: { sid: string; jti: string }) =>
          sign(
            { sub: userId, sid: c.sid, jti: c.jti, type: 'refresh' },
            { secret: OTHER_SECRET }
          ),
      ],
      [
        'alg none',
        (c: { sid: string; jti: string }) =>
          sign(
            { sub: userId, sid: c.sid, jti: c.jti, type: 'refresh' },
            { alg: 'none' }
          ),
      ],
      [
        'an expired token',
        (c: { sid: string; jti: string }) =>
          sign({
            sub: userId,
            sid: c.sid,
            jti: c.jti,
            type: 'refresh',
            iat: now() - 100,
            exp: now() - 50,
          }),
      ],
      [
        'an iat in the future',
        (c: { sid: string; jti: string }) =>
          sign({
            sub: userId,
            sid: c.sid,
            jti: c.jti,
            type: 'refresh',
            iat: now() + 3600,
          }),
      ],
      [
        'no sid',
        (c: { sid: string; jti: string }) =>
          sign({ sub: userId, jti: c.jti, type: 'refresh' }),
      ],
      [
        'no jti',
        (c: { sid: string; jti: string }) =>
          sign({ sub: userId, sid: c.sid, type: 'refresh' }),
      ],
      ['garbage', () => 'not.a.jwt'],
    ])('%s', async (_label, make) => {
      const l = await login();
      const before = await row(l.sid);
      const res = await refresh(make(l));
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
      expect(res.written).toEqual([]);
      expect(await row(l.sid)).toEqual(before);
    });

    it('a missing cookie: 401 with nothing cleared, and it does not use up the address allowance', async () => {
      const same = { ...SAME, 'x-ceviora-client-ip': '203.0.113.77' };
      const res = await refresh(null, same);
      expect(res.status).toBe(401);
      expect(res.setCookies).toEqual([]);
      expect(res.written).toEqual([]);
      // 40 cookie-less requests (the limit is 30 a minute) leave the address free to refresh
      for (let i = 0; i < 40; i++)
        expect((await refresh(null, same)).status).toBe(401);
      const l = await login();
      expect((await refresh(l.refresh, same)).status).toBe(200);
    });

    it('a signed token whose sub is not the session owner', async () => {
      const l = await login();
      const other = await db.user.create({
        data: {
          email: `other-${stamp}-${seq}@example.test`,
          passwordHash: 'x',
          name: 'o',
        },
      });
      const before = await row(l.sid);
      const res = await refresh(
        sign({ sub: other.id, sid: l.sid, jti: l.jti, type: 'refresh' })
      );
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
      expect(await row(l.sid)).toEqual(before);
    });

    it('a session that does not exist', async () => {
      const res = await refresh(
        sign({
          sub: userId,
          sid: randomUUID(),
          jti: randomUUID(),
          type: 'refresh',
        })
      );
      expect(res.status).toBe(401);
    });

    it('does not read a Bearer refresh token', async () => {
      const l = await login();
      const res = await refresh(null, {
        ...SAME,
        authorization: `Bearer ${l.refresh}`,
      });
      expect(res.status).toBe(401);
      expect((await row(l.sid)).token).toBe(l.jti);
    });

    it('an expired session row', async () => {
      const l = await login();
      await db.session.update({
        where: { id: l.sid },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect((await refresh(l.refresh)).status).toBe(401);
    });

    it('a revoked session row', async () => {
      const l = await login();
      await store.revokeSession(l.sid);
      expect((await refresh(l.refresh)).status).toBe(401);
    });
  });

  describe('rotation, race and reuse', () => {
    it('a rotated-away token within 10 s: 409, no Set-Cookie, nothing revoked', async () => {
      const l = await login();
      const ok = await refresh(l.refresh);
      expect(ok.status).toBe(200);
      const res = await refresh(l.refresh);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'refresh raced' });
      expect(res.setCookies).toEqual([]);
      expect(res.written).toEqual([]);
      const r = await row(l.sid);
      expect(r.revokedAt).toBeNull();
      expect(r.isActive).toBe(true);
      // the winner's token still works
      expect(
        (await refresh(ok.written.find(w => w.name === 'refresh_token')!.value))
          .status
      ).toBe(200);
    });

    it('a rotated-away token after 10 s: 401, the session is revoked, the current token is dead too, sockets are closed', async () => {
      const l = await login();
      const ok = await refresh(l.refresh);
      const current = ok.written.find(w => w.name === 'refresh_token')!.value;
      await db.$executeRaw`UPDATE sessions SET "updatedAt" = now() - interval '20 seconds' WHERE id = ${l.sid}`;
      const disconnect = vi.fn();
      (globalThis as { io?: unknown }).io = {
        in: vi.fn(() => ({ disconnectSockets: disconnect })),
      };
      const res = await refresh(l.refresh);
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
      expect((await row(l.sid)).revokedAt).not.toBeNull();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect((await refresh(current)).status).toBe(401);
    });

    const refreshTokenOf = (r: {
      written: { name: string; value: string }[];
    }) => r.written.find(w => w.name === 'refresh_token')!.value;

    it('N -> N+1 -> N+2, then N inside the window: 401, the row is revoked, N+2 is dead too (a replay, not a race)', async () => {
      const n = await login();
      const n1 = await refresh(n.refresh);
      const n2 = await refresh(refreshTokenOf(n1));
      expect(n2.status).toBe(200);
      const res = await refresh(n.refresh);
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
      expect((await row(n.sid)).revokedAt).not.toBeNull();
      expect((await refresh(refreshTokenOf(n2))).status).toBe(401);
    });

    it('N -> N+1 -> N+2, then N+1 inside the window: 409 (the previous generation), nothing revoked', async () => {
      const n = await login();
      const n1 = await refresh(n.refresh);
      const n2 = await refresh(refreshTokenOf(n1));
      const res = await refresh(refreshTokenOf(n1));
      expect(res.status).toBe(409);
      expect(res.setCookies).toEqual([]);
      expect((await row(n.sid)).revokedAt).toBeNull();
      expect((await refresh(refreshTokenOf(n2))).status).toBe(200);
    });

    it('a session that keeps rotating: an old token inside the window is a reuse, whatever the last rotation', async () => {
      const n = await login();
      let current = n.refresh;
      for (let i = 0; i < 4; i++)
        current = refreshTokenOf(await refresh(current));
      const res = await refresh(n.refresh);
      expect(res.status).toBe(401);
      expect((await row(n.sid)).revokedAt).not.toBeNull();
    });

    it('the previous token after the window is a reuse as well', async () => {
      const n = await login();
      await refresh(n.refresh);
      await db.$executeRaw`UPDATE sessions SET "updatedAt" = now() - interval '20 seconds' WHERE id = ${n.sid}`;
      expect((await refresh(n.refresh)).status).toBe(401);
      expect((await row(n.sid)).revokedAt).not.toBeNull();
    });

    it('a rotation that loses because the session ended meanwhile is a 401, not a 409', async () => {
      const l = await login();
      // the session is revoked between the route reading it and its compare-and-set
      const real = store.rotateSession;
      const spy = vi
        .spyOn(store, 'rotateSession')
        .mockImplementationOnce(async (...args) => {
          await store.revokeSession(l.sid);
          return real(...args);
        });
      const res = await refresh(l.refresh);
      spy.mockRestore();
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
    });

    it('the new access token is issued at the time the request started (iat = now)', async () => {
      const l = await login();
      const before = Math.floor(Date.now() / 1000);
      const res = await refresh(l.refresh);
      const access = jwt.decode(
        res.written.find(w => w.name === 'access_token')!.value
      ) as { iat: number };
      expect(access.iat).toBeGreaterThanOrEqual(before);
      expect(access.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    });

    it('two concurrent requests with the same token: exactly one 200, the other 409 without cookies', async () => {
      for (let round = 0; round < 8; round++) {
        const l = await login();
        const results = await Promise.all([
          refresh(l.refresh),
          refresh(l.refresh),
        ]);
        const statuses = results.map(r => r.status).sort();
        expect(statuses, `round ${round}`).toEqual([200, 409]);
        const loser = results.find(r => r.status === 409)!;
        expect(loser.setCookies).toEqual([]);
        // (the jar is shared by the two concurrent calls, so only the winner's writes can be told apart by status)
        expect((await row(l.sid)).revokedAt).toBeNull();
      }
    });

    it('rotateSession is a compare-and-set: of 5 concurrent rotations from the same jti exactly one wins', async () => {
      const s = await store.createSession(userId);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          store.rotateSession(s.id, s.jti, randomUUID())
        )
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('the user is checked as on every request', () => {
    it('a password change after the token was issued: 401 and the row is revoked', async () => {
      const l = await login();
      await db.user.update({
        where: { id: userId },
        data: { passwordChangedAt: new Date(Date.now() + 1000) },
      });
      const res = await refresh(l.refresh);
      expect(res.status).toBe(401);
      clearsBoth(res.setCookies);
      expect((await row(l.sid)).revokedAt).not.toBeNull();
    });

    it('PasswordService.forcePasswordReset revokes every session of the user', async () => {
      const a = await login();
      const b = await login();
      const { PasswordService } = await import('@/app/lib/auth/password');
      const result = await PasswordService.forcePasswordReset(
        userId,
        'Brand-New-Password-123!x',
        userId
      );
      expect(result.success).toBe(true);
      expect((await row(a.sid)).revokedAt).not.toBeNull();
      expect((await row(b.sid)).revokedAt).not.toBeNull();
      expect((await refresh(a.refresh)).status).toBe(401);
      expect((await refresh(b.refresh)).status).toBe(401);
    });

    it('a deleted user: 401 and the row is revoked', async () => {
      const l = await login();
      await db.user.update({
        where: { id: userId },
        data: { deletedAt: new Date() },
      });
      expect((await refresh(l.refresh)).status).toBe(401);
      expect((await row(l.sid)).revokedAt).not.toBeNull();
    });

    it('a locked user: 423 with no cookie touched and the session kept; once the lock ends the same token refreshes', async () => {
      const l = await login();
      await db.user.update({
        where: { id: userId },
        data: { lockedUntil: new Date(Date.now() + 60_000) },
      });
      const res = await refresh(l.refresh);
      expect(res.status).toBe(423);
      expect(res.body).toMatchObject({ code: 'ACCOUNT_LOCKED' });
      expect(res.setCookies).toEqual([]);
      expect(res.written).toEqual([]);
      expect((await row(l.sid)).revokedAt).toBeNull();
      expect((await row(l.sid)).token).toBe(l.jti);
      await db.user.update({
        where: { id: userId },
        data: { lockedUntil: new Date(Date.now() - 1000) },
      });
      expect((await refresh(l.refresh)).status).toBe(200);
    });
  });

  describe('a database failure is a 503 and leaves the cookies alone', () => {
    it('session lookup fails', async () => {
      const l = await login();
      vi.spyOn(appPrisma.session, 'findUnique').mockRejectedValueOnce(
        new Error('connection refused')
      );
      const res = await refresh(l.refresh);
      expect(res.status).toBe(503);
      expect(res.setCookies).toEqual([]);
      expect(res.written).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain('connection');
      expect((await row(l.sid)).token).toBe(l.jti);
    });

    it('user lookup fails', async () => {
      const l = await login();
      vi.spyOn(appPrisma.user, 'findUnique').mockRejectedValueOnce(
        new Error('connection refused')
      );
      const res = await refresh(l.refresh);
      expect(res.status).toBe(503);
      expect(res.setCookies).toEqual([]);
    });
  });

  describe('production cookie names', () => {
    it('reads only __Host-refresh_token: the plain name, and a name with a leading space, are 401', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      const l = await login();
      expect((await refresh(l.refresh, SAME, 'refresh_token')).status).toBe(
        401
      );
      expect(
        (await refresh(l.refresh, SAME, ' __Host-refresh_token')).status
      ).toBe(401);
      expect((await row(l.sid)).token).toBe(l.jti);
      expect(
        (await refresh(l.refresh, SAME, '__Host-refresh_token')).status
      ).toBe(200);
    });
  });

  describe('request shape', () => {
    it.each([
      ['Sec-Fetch-Site: same-site', { 'sec-fetch-site': 'same-site' }],
      ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
      ['another Origin', { origin: 'https://evil.example' }],
      ['neither header', {}],
    ])(
      '%s -> 403 before the database, the token is not used',
      async (_l, headers) => {
        const l = await login();
        const res = await refresh(l.refresh, headers);
        expect(res.status).toBe(403);
        expect((await row(l.sid)).token).toBe(l.jti);
      }
    );

    it.each([
      'text/plain',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
    ])('%s -> 415', async type => {
      const l = await login();
      const res = await refresh(l.refresh, { ...SAME, 'content-type': type });
      expect(res.status).toBe(415);
      expect((await row(l.sid)).token).toBe(l.jti);
    });

    it('has no GET (405)', () => {
      expect('GET' in refreshRoute).toBe(false);
    });
  });

  describe('logout and sign out everywhere', () => {
    const logout = async (
      method: 'POST' | 'GET',
      token: string | null,
      headers: Record<string, string> = SAME
    ) => {
      jar.incoming.clear();
      jar.written.length = 0;
      if (token) jar.incoming.set('refresh_token', token);
      const req = new NextRequest('http://localhost:33000/api/auth/logout', {
        method,
        headers: { host: 'localhost:33000', ...headers },
      });
      return method === 'POST' ? logoutRoute.POST(req) : logoutRoute.GET(req);
    };

    it('POST revokes the session of the refresh cookie (no access token needed); the old token is then 401', async () => {
      const l = await login();
      const res = await logout('POST', l.refresh);
      expect(res.status).toBe(200);
      expect((await row(l.sid)).revokedAt).not.toBeNull();
      expect((await refresh(l.refresh)).status).toBe(401);
    });

    it('POST with a garbage or absent refresh cookie is still 200', async () => {
      expect((await logout('POST', 'garbage')).status).toBe(200);
      expect((await logout('POST', null)).status).toBe(200);
    });

    it("POST cannot revoke another user's session with a token of its own (sub mismatch)", async () => {
      const l = await login();
      const forged = sign({
        sub: randomUUID(),
        sid: l.sid,
        jti: l.jti,
        type: 'refresh',
      });
      await logout('POST', forged);
      expect((await row(l.sid)).revokedAt).toBeNull();
    });

    it('a same-origin GET revokes; a cross-site GET does not', async () => {
      const a = await login();
      const cross = await logout('GET', a.refresh, {
        'sec-fetch-site': 'cross-site',
      });
      expect(cross.status).toBe(307);
      expect((await row(a.sid)).revokedAt).toBeNull();
      const none = await logout('GET', a.refresh, {});
      expect((await row(a.sid)).revokedAt).toBeNull();
      expect(none.status).toBe(307);
      await logout('GET', a.refresh, SAME);
      expect((await row(a.sid)).revokedAt).not.toBeNull();
    });

    it("DELETE /api/user/sessions revokes every session of the caller and no one else's", async () => {
      const a = await login();
      const b = await login();
      const other = await db.user.create({
        data: {
          email: `bystander-${stamp}@example.test`,
          passwordHash: 'x',
          name: 'b',
        },
      });
      const c = await login(other.id, other.email);
      const bearer = auth.signAccessToken({
        sub: userId,
        email,
        role: 'ADMIN',
      });
      const res = await sessionsRoute.DELETE(
        new NextRequest('http://localhost:33000/api/user/sessions', {
          method: 'DELETE',
          headers: {
            host: 'localhost:33000',
            authorization: `Bearer ${bearer}`,
            'x-ceviora-client-ip': ip(),
          },
        })
      );
      expect(res.status).toBe(200);
      expect((await row(a.sid)).revokedAt).not.toBeNull();
      expect((await row(b.sid)).revokedAt).not.toBeNull();
      expect((await row(c.sid)).revokedAt).toBeNull();
      await db.session.deleteMany({ where: { userId: other.id } });
      await db.user.delete({ where: { id: other.id } });
    });

    describe('the sessions of a user', () => {
      const asUser = (name: string, id: string, mail: string) => ({
        authorization: `Bearer ${auth.signAccessToken({ sub: id, email: mail, role: 'ADMIN' })}`,
        host: 'localhost:33000',
        'x-ceviora-client-ip': ip(),
        name,
      });
      const headersFor = (extra: Record<string, string> = {}) => {
        const { name: _n, ...h } = asUser('x', userId, email);
        return { ...h, ...extra };
      };

      it('GET marks the session of this browser (the sid of its refresh cookie) as current', async () => {
        const a = await login();
        const b = await login();
        const res = await sessionsRoute.GET(
          new NextRequest('http://localhost:33000/api/user/sessions', {
            headers: headersFor({ cookie: `refresh_token=${b.refresh}` }),
          })
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        const byId = Object.fromEntries(
          body.sessions.map((x: { id: string; isCurrent: boolean }) => [
            x.id,
            x.isCurrent,
          ])
        );
        expect(byId[b.sid]).toBe(true);
        expect(byId[a.sid]).toBe(false);
      });

      it('DELETE /[sessionId] revokes one own session; its refresh token stops working, the others keep working', async () => {
        const a = await login();
        const b = await login();
        const res = await sessionRoute.DELETE(
          new NextRequest(`http://localhost:33000/api/user/sessions/${a.sid}`, {
            method: 'DELETE',
            headers: headersFor(),
          }),
          { params: Promise.resolve({ sessionId: a.sid }) }
        );
        expect(res.status).toBe(200);
        expect(res.headers.getSetCookie()).toEqual([]);
        expect((await row(a.sid)).revokedAt).not.toBeNull();
        expect((await refresh(a.refresh)).status).toBe(401);
        expect((await refresh(b.refresh)).status).toBe(200);
      });

      it('DELETE /[sessionId] of the current browser session also drops the cookies', async () => {
        const a = await login();
        const res = await sessionRoute.DELETE(
          new NextRequest(`http://localhost:33000/api/user/sessions/${a.sid}`, {
            method: 'DELETE',
            headers: headersFor({ cookie: `refresh_token=${a.refresh}` }),
          }),
          { params: Promise.resolve({ sessionId: a.sid }) }
        );
        expect(res.status).toBe(200);
        clearsBoth(res.headers.getSetCookie());
      });

      it("DELETE /[sessionId] of another user's session, of an unknown id and of a malformed id: 404, nothing revoked", async () => {
        const other = await db.user.create({
          data: {
            email: `victim-${stamp}-${seq}@example.test`,
            passwordHash: 'x',
            name: 'v',
          },
        });
        const theirs = await login(other.id, other.email);
        for (const id of [theirs.sid, randomUUID(), 'not-a-uuid']) {
          const res = await sessionRoute.DELETE(
            new NextRequest(`http://localhost:33000/api/user/sessions/${id}`, {
              method: 'DELETE',
              headers: headersFor(),
            }),
            { params: Promise.resolve({ sessionId: id }) }
          );
          expect(res.status, id).toBe(404);
        }
        expect((await row(theirs.sid)).revokedAt).toBeNull();
      });
    });

    it('a password change is one transaction: when ending the sessions fails, the password is not changed either', async () => {
      const l = await login();
      const before = await db.user.findUniqueOrThrow({ where: { id: userId } });
      vi.spyOn(store, 'revokeAllSessions').mockRejectedValueOnce(
        new Error('boom')
      );
      const { PasswordService } = await import('@/app/lib/auth/password');
      await expect(
        PasswordService.forcePasswordReset(
          userId,
          'Another-New-Password-1!x',
          userId
        )
      ).rejects.toThrow('boom');
      const after = await db.user.findUniqueOrThrow({ where: { id: userId } });
      expect(after.passwordHash).toBe(before.passwordHash);
      expect((await row(l.sid)).revokedAt).toBeNull();
    });
  });
});

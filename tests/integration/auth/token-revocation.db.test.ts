// @vitest-environment node
/**
 * PTL-4 (rest): signing a session out ends the access tokens already issued (User.tokensValidAfter), against a real
 * PostgreSQL: the real session routes, the real Session / User rows, real tokens. Only `next/headers` is replaced.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39784/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/token-revocation.db.test.ts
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
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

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

describe.skipIf(!url)('access token revocation against PostgreSQL', () => {
  let db: PrismaClient;
  let auth: typeof import('@/app/api/_lib/auth');
  let store: typeof import('@/app/api/_lib/auth/session-store');
  let resolution: typeof import('@/app/api/_lib/auth/user-resolution');
  let handshake: typeof import('@/app/lib/auth/socket-handshake');
  let refreshRoute: { POST: (r: NextRequest) => Promise<Response> };
  let sessionsRoute: { DELETE: (r: NextRequest) => Promise<Response> };
  let sessionRoute: {
    DELETE: (
      r: NextRequest,
      c: { params: Promise<{ sessionId: string }> }
    ) => Promise<Response>;
  };

  const stamp = `${Date.now()}`;
  let userId: string;
  let email: string;
  let seq = 0;
  const ip = () => `198.51.100.${(++seq % 250) + 1}`;
  const claims = () => ({ sub: userId, email, role: 'ADMIN' });
  const secondsAgo = (n: number) => new Date(Date.now() - n * 1000);
  const accessAt = (d: Date) => auth.signAccessToken(claims(), d);
  const state = (token: string) => resolution.resolveUserFromToken(token);
  const revoked = { ok: false, reason: 'token-revoked' };

  const login = async () => {
    jar.written.length = 0;
    await auth.setAuthCookies(claims());
    const refresh = jar.written.find(
      w => w.name.endsWith('refresh_token') && w.value
    )!.value;
    return { refresh, sid: auth.verifyRefreshSession(refresh)!.sid };
  };
  /** A login whose `lastActivity` is long ago, for tests that sign out at a time in the past (the cut-off is max(now, lastActivity)). */
  const oldLogin = async () => {
    const s = await login();
    await db.session.update({
      where: { id: s.sid },
      data: { lastActivity: secondsAgo(1000) },
    });
    return s;
  };
  const refreshWith = async (token: string) => {
    jar.incoming.clear();
    jar.written.length = 0;
    jar.incoming.set('refresh_token', token);
    const res = await refreshRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/refresh', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-ceviora-client-ip': ip(),
        },
        body: '{}',
      })
    );
    return {
      status: res.status,
      access: jar.written.find(w => w.name.endsWith('access_token') && w.value)
        ?.value,
    };
  };
  const bearerHeaders = () => ({
    authorization: `Bearer ${accessAt(secondsAgo(30))}`,
    host: 'localhost:33000',
    'x-ceviora-client-ip': ip(),
  });
  const deleteOne = (sid: string) =>
    sessionRoute.DELETE(
      new NextRequest(`http://localhost:33000/api/user/sessions/${sid}`, {
        method: 'DELETE',
        headers: bearerHeaders(),
      }),
      { params: Promise.resolve({ sessionId: sid }) }
    );
  const deleteAll = () =>
    sessionsRoute.DELETE(
      new NextRequest('http://localhost:33000/api/user/sessions', {
        method: 'DELETE',
        headers: bearerHeaders(),
      })
    );
  const validAfter = async () =>
    (await db.user.findUniqueOrThrow({ where: { id: userId } }))
      .tokensValidAfter;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    auth = await import('@/app/api/_lib/auth');
    store = await import('@/app/api/_lib/auth/session-store');
    resolution = await import('@/app/api/_lib/auth/user-resolution');
    handshake = await import('@/app/lib/auth/socket-handshake');
    refreshRoute = await import('@/app/api/auth/refresh/route');
    sessionsRoute = await import('@/app/api/user/sessions/route');
    sessionRoute = await import('@/app/api/user/sessions/[sessionId]/route');
    email = `tokrev-${stamp}@example.test`;
    userId = (
      await db.user.create({
        data: { email, passwordHash: 'x', name: 'tokrev', role: 'ADMIN' },
      })
    ).id;
  });

  afterAll(async () => {
    if (db) {
      await db.session.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    }
  });

  beforeEach(async () => {
    await db.session.deleteMany({ where: { userId } });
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
    delete (globalThis as { io?: unknown }).io;
  });

  it('DELETE /api/user/sessions: an access token issued before is 401 (token-revoked), one issued after passes', async () => {
    const before = accessAt(secondsAgo(30));
    expect((await state(before)).ok).toBe(true);
    expect((await deleteAll()).status).toBe(200);
    expect(await state(before)).toEqual(revoked);
    expect(await validAfter()).not.toBeNull();
    expect((await state(accessAt(new Date(Date.now() + 2000)))).ok).toBe(true);
  });

  it('DELETE /api/user/sessions/[id]: every access token of the user is rejected, the refresh token of another session still works', async () => {
    const a = await login();
    const b = await login();
    const before = accessAt(secondsAgo(30));
    expect((await deleteOne(a.sid)).status).toBe(200);
    expect(await state(before)).toEqual(revoked);
    expect((await refreshWith(a.refresh)).status).toBe(401);
    expect((await refreshWith(b.refresh)).status).toBe(200);
  });

  it('a 404 (another id, unknown id) does not move tokensValidAfter', async () => {
    expect(
      (await deleteOne('3f6c1c0e-6b0e-4d0e-9d0e-0a0a0a0a0a0a')).status
    ).toBe(404);
    expect(await validAfter()).toBeNull();
    expect((await state(accessAt(secondsAgo(30)))).ok).toBe(true);
  });

  it('a token issued in the same second as the sign-out is rejected (fail closed); the next second passes', async () => {
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 400);
    const a = await login();
    await store.signOutSession(a.sid, userId, at);
    const sameSecond = new Date(at.getTime() - 400);
    expect(await state(accessAt(sameSecond))).toEqual(revoked);
    expect((await state(accessAt(new Date(at.getTime() + 1000)))).ok).toBe(
      true
    );
  });

  it('the later of passwordChangedAt and tokensValidAfter is the boundary', async () => {
    const a = await oldLogin();
    await store.signOutSession(a.sid, userId, secondsAgo(100));
    await db.user.update({
      where: { id: userId },
      data: { passwordChangedAt: secondsAgo(50) },
    });
    expect((await state(accessAt(secondsAgo(70)))).ok).toBe(false);
    expect((await state(accessAt(secondsAgo(40)))).ok).toBe(true);
    await db.user.update({
      where: { id: userId },
      data: {
        passwordChangedAt: secondsAgo(200),
        tokensValidAfter: secondsAgo(20),
      },
    });
    expect((await state(accessAt(secondsAgo(40)))).ok).toBe(false);
    expect((await state(accessAt(secondsAgo(10)))).ok).toBe(true);
  });

  it('tokensValidAfter never moves back (a node with a slow clock does not revive revoked tokens)', async () => {
    const a = await oldLogin();
    const b = await oldLogin();
    const late = secondsAgo(10);
    await store.signOutSession(a.sid, userId, late);
    const stored = await validAfter();
    expect(stored!.getTime()).toBe(late.getTime());
    await store.signOutSession(b.sid, userId, secondsAgo(60));
    expect((await validAfter())!.getTime()).toBe(late.getTime());
    await store.signOutAllSessions(userId, secondsAgo(120));
    expect((await validAfter())!.getTime()).toBe(late.getTime());
    expect((await state(accessAt(secondsAgo(30)))).ok).toBe(false);
    // a later sign-out does move it forward
    const later = secondsAgo(5);
    await store.signOutAllSessions(userId, later);
    expect((await validAfter())!.getTime()).toBe(later.getTime());
  });

  // The refresh route waits for the next second when it falls in the second of a sign-out, so the access token it
  // issues is accepted: the same-second refresh test file pins that behaviour. Here only the refresh itself is
  // checked.
  it('a refresh of a live session right after another session was signed out succeeds', async () => {
    const a = await login();
    const b = await login();
    await store.signOutSession(a.sid, userId, new Date());
    expect((await refreshWith(b.refresh)).status).toBe(200);
  });

  it('a refresh that committed its rotation just before the sign-out (iat later than the sign-out time) is covered', async () => {
    const t = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
    const refreshNow = new Date(t.getTime() + 1000);
    for (const all of [false, true]) {
      const s = await oldLogin();
      const jti = auth.verifyRefreshSession(s.refresh)!.jti;
      expect(
        await store.rotateSession(s.sid, jti, `${jti}-next`, refreshNow)
      ).toBe(true);
      const issued = accessAt(refreshNow);
      await db.user.update({
        where: { id: userId },
        data: { tokensValidAfter: null },
      });
      if (all) await store.signOutAllSessions(userId, t);
      else await store.signOutSession(s.sid, userId, t);
      expect(await state(issued), String(all)).toEqual(revoked);
      expect((await validAfter())!.getTime()).toBe(refreshNow.getTime());
      expect(
        (await state(accessAt(new Date(refreshNow.getTime() + 1000)))).ok
      ).toBe(true);
    }
  });

  it('a replayed (rotated-away) refresh token ends the session and every access token issued so far', async () => {
    const a = await login();
    const first = await refreshWith(a.refresh);
    expect(first.status).toBe(200);
    const second = await refreshWith(
      jar.written.find(w => w.name.endsWith('refresh_token') && w.value)!.value
    );
    expect(second.status).toBe(200);
    const issuedByChain = first.access!;
    const before = accessAt(secondsAgo(30));
    expect((await state(before)).ok).toBe(true);
    // the first token again: two rotations ago, so not the "previous jti" of a race: reuse
    expect((await refreshWith(a.refresh)).status).toBe(401);
    expect(await state(issuedByChain)).toEqual(revoked);
    expect(await state(before)).toEqual(revoked);
    expect(await validAfter()).not.toBeNull();
  });

  it('a password change and a sign-out of the same user, run together many times, never deadlock', async () => {
    const { PasswordService } = await import('@/app/lib/auth/password');
    const storePassword = (
      PasswordService as unknown as {
        storePassword: (id: string, hash: string) => Promise<void>;
      }
    ).storePassword.bind(PasswordService);
    for (let i = 0; i < 25; i++) {
      const a = await login();
      await login();
      const results = await Promise.allSettled([
        storePassword(userId, 'x'),
        store.signOutAllSessions(userId),
        storePassword(userId, 'x'),
        store.signOutSession(a.sid, userId),
      ]);
      expect(
        results
          .filter(r => r.status === 'rejected')
          .map(r => String((r as PromiseRejectedResult).reason)),
        `round ${i}`
      ).toEqual([]);
    }
  });

  it('Socket.IO handshake: access and websocket tokens issued before are refused', async () => {
    const ws = auth.signWebSocketToken(claims());
    const access = accessAt(secondsAgo(30));
    expect((await handshake.authenticateSocketToken(ws)).ok).toBe(true);
    await store.signOutAllSessions(userId, new Date(Date.now() + 1500));
    expect((await handshake.authenticateSocketToken(ws)).ok).toBe(false);
    expect((await handshake.authenticateSocketToken(access)).ok).toBe(false);
  });
});

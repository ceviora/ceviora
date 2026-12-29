// @vitest-environment node
/**
 * A refresh in the second of a sign-out (User.tokensValidAfter) waits for the next second before it signs, so the access
 * token it issues is not rejected (token-revoked), against a real PostgreSQL: the real refresh route, real rows and tokens.
 * Only `next/headers` is replaced.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/refresh-same-second.db.test.ts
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
import jwt from 'jsonwebtoken';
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
// The wait itself is real except in the one test that runs a sign-out during it
const during = vi.hoisted(() => ({
  hook: null as null | (() => Promise<void>),
  sleeps: [] as number[],
}));
vi.mock('node:timers/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...real,
    setTimeout: async (ms: number, ...rest: unknown[]) => {
      during.sleeps.push(ms);
      if (during.hook) {
        const hook = during.hook;
        during.hook = null;
        await hook();
      }
      return (
        real.setTimeout as (ms: number, ...r: unknown[]) => Promise<unknown>
      )(ms, ...rest);
    },
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)(
  'refresh in the second of a sign-out (PostgreSQL)',
  () => {
    let db: PrismaClient;
    let auth: typeof import('@/app/api/_lib/auth');
    let store: typeof import('@/app/api/_lib/auth/session-store');
    let resolution: typeof import('@/app/api/_lib/auth/user-resolution');
    let refreshRoute: { POST: (r: NextRequest) => Promise<Response> };

    const stamp = `${Date.now()}`;
    let userId: string;
    let email: string;
    let seq = 0;
    const ip = () => `198.51.100.${(++seq % 250) + 1}`;
    const claims = () => ({ sub: userId, email, role: 'ADMIN' });

    const login = async () => {
      jar.written.length = 0;
      await auth.setAuthCookies(claims());
      const refresh = jar.written.find(
        w => w.name.endsWith('refresh_token') && w.value
      )!.value;
      return { refresh, sid: auth.verifyRefreshSession(refresh)!.sid };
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
        access: jar.written.find(
          w => w.name.endsWith('access_token') && w.value
        )?.value,
      };
    };
    const setCutoff = (d: Date | null) =>
      db.user.update({ where: { id: userId }, data: { tokensValidAfter: d } });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      delete process.env['UNIFIED_RATE_LIMITING'];
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 10 });
      auth = await import('@/app/api/_lib/auth');
      store = await import('@/app/api/_lib/auth/session-store');
      resolution = await import('@/app/api/_lib/auth/user-resolution');
      refreshRoute = await import('@/app/api/auth/refresh/route');
      email = `samesec-${stamp}@example.test`;
      userId = (
        await db.user.create({
          data: { email, passwordHash: 'x', name: 'samesec', role: 'ADMIN' },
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
      during.hook = null;
      during.sleeps.length = 0;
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
    });

    /** Start in the first half of a second, so a refresh in the second of a cut-off set now has about half a second to wait. */
    const inFirstHalf = async () => {
      const into = Date.now() % 1000;
      if (into > 500) await new Promise(r => setTimeout(r, 1005 - into));
    };
    const waitedCount = async () =>
      (
        await (
          (
            await import('@/app/lib/monitoring/metrics')
          ).metricsRegistry.getSingleMetric(
            'ceviora_auth_refresh_waited_total'
          ) as { get: () => Promise<{ values: { value: number }[] }> }
        ).get()
      ).values[0]!.value;
    const cutoffOf = async () =>
      (await db.user.findUniqueOrThrow({ where: { id: userId } }))
        .tokensValidAfter!;

    it('a refresh right after a sign-out of another session waits once (at most a second) and issues an access token that is accepted', async () => {
      await inFirstHalf();
      const a = await login();
      const b = await login();
      await store.signOutSession(a.sid, userId, new Date());
      const before = await waitedCount();
      const res = await refreshWith(b.refresh);
      expect(res.status).toBe(200);
      expect(during.sleeps.length).toBeGreaterThanOrEqual(1);
      expect(during.sleeps.length).toBeLessThanOrEqual(3);
      expect(during.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
        1000
      );
      expect(during.sleeps[0]).toBeGreaterThan(0);
      expect(during.sleeps[0]).toBeLessThanOrEqual(1000);
      expect(await waitedCount()).toBe(before + 1);
      expect((await resolution.resolveUserFromToken(res.access!)).ok).toBe(
        true
      );
      const iat = (jwt.decode(res.access!) as { iat: number }).iat;
      // iat is the real time of signing: after the second of the cut-off, never moved forward
      expect(iat).toBeGreaterThan(
        Math.floor((await cutoffOf()).getTime() / 1000)
      );
      expect(iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    });

    it('the session row after a refresh that waited has lastActivity not before the iat of the access token', async () => {
      await inFirstHalf();
      const s = await login();
      await setCutoff(new Date());
      const res = await refreshWith(s.refresh);
      expect(res.status).toBe(200);
      expect(during.sleeps.length).toBeGreaterThanOrEqual(1);
      expect(during.sleeps.length).toBeLessThanOrEqual(3);
      expect(during.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
        1000
      );
      const iat = (jwt.decode(res.access!) as { iat: number }).iat;
      const row = await db.session.findUniqueOrThrow({ where: { id: s.sid } });
      expect(
        Math.floor(row.lastActivity.getTime() / 1000)
      ).toBeGreaterThanOrEqual(iat);
    });

    it('a cut-off in the same second waits (one sleep, at most a second); one in an earlier second does not wait', async () => {
      await inFirstHalf();
      const waited = await login();
      await setCutoff(new Date());
      const slow = await refreshWith(waited.refresh);
      expect(slow.status).toBe(200);
      expect(during.sleeps.length).toBeGreaterThanOrEqual(1);
      expect(during.sleeps.length).toBeLessThanOrEqual(3);
      expect(during.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
        1000
      );
      expect(during.sleeps[0]).toBeLessThanOrEqual(1000);
      expect((await resolution.resolveUserFromToken(slow.access!)).ok).toBe(
        true
      );

      during.sleeps.length = 0;
      const quick = await login();
      await setCutoff(new Date(Date.now() - 5000));
      const fast = await refreshWith(quick.refresh);
      expect(fast.status).toBe(200);
      expect(during.sleeps).toHaveLength(0);
      expect((await resolution.resolveUserFromToken(fast.access!)).ok).toBe(
        true
      );
    });

    it('a session signed out during the wait is 401 and gets no cookie with a token', async () => {
      await inFirstHalf();
      const s = await login();
      await setCutoff(new Date());
      let ran = false;
      during.hook = async () => {
        ran = true;
        await db.session.update({
          where: { id: s.sid },
          data: { revokedAt: new Date() },
        });
      };
      const res = await refreshWith(s.refresh);
      expect(ran).toBe(true);
      expect(res.status).toBe(401);
      expect(res.access ?? '').toBe('');
    });

    it('a session that reaches its absolute expiry during the wait is 401, not a signing failure', async () => {
      await inFirstHalf();
      const s = await login();
      await setCutoff(new Date());
      await db.session.update({
        where: { id: s.sid },
        data: { expiresAt: new Date(Date.now() + 150) },
      });
      const res = await refreshWith(s.refresh);
      expect(during.sleeps.length).toBeGreaterThanOrEqual(1);
      expect(during.sleeps.length).toBeLessThanOrEqual(3);
      expect(during.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
        1000
      );
      expect(res.status).toBe(401);
      expect(res.access ?? '').toBe('');
    });

    describe('close to the absolute expiry', () => {
      // One wait for the next second: a timer that fires a little early is waited out again (up to three sleeps), and
      // the sleeps add up to a second at most
      const expectOneWait = (sleeps: number[]) => {
        expect(sleeps.length).toBeGreaterThanOrEqual(1);
        expect(sleeps.length).toBeLessThanOrEqual(3);
        expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1000);
      };
      const resultCount = async (result: string) => {
        const metric = (
          await import('@/app/lib/monitoring/metrics')
        ).metricsRegistry.getSingleMetric('ceviora_auth_refresh_total') as {
          get: () => Promise<{
            values: { value: number; labels: { result?: string } }[];
          }>;
        };
        return (
          (await metric.get()).values.find(v => v.labels.result === result)
            ?.value ?? 0
        );
      };
      const setExpiry = (sid: string, at: number) =>
        db.session.update({
          where: { id: sid },
          data: { expiresAt: new Date(at) },
        });
      const secondStart = () => Math.floor(Date.now() / 1000) * 1000;

      it('no wait: less than a second of lifetime left is 401 (invalid), not a signing failure', async () => {
        await inFirstHalf();
        const s = await login();
        // later than now, but inside the current second
        await setExpiry(s.sid, secondStart() + 990);
        const before = await resultCount('invalid');
        const res = await refreshWith(s.refresh);
        expect(during.sleeps).toHaveLength(0);
        expect(res.status).toBe(401);
        expect(res.access ?? '').toBe('');
        expect(await resultCount('invalid')).toBe(before + 1);
      });

      it('no wait: a whole second left is refreshed', async () => {
        await inFirstHalf();
        const s = await login();
        await setExpiry(s.sid, secondStart() + 2000);
        const res = await refreshWith(s.refresh);
        expect(during.sleeps).toHaveLength(0);
        expect(res.status).toBe(200);
        expect(res.access).toBeTruthy();
      });

      it('after a wait: less than a second left after the next second starts is 401 (invalid)', async () => {
        await inFirstHalf();
        const s = await login();
        await setCutoff(new Date());
        // alive when the wait ends (the next second starts), with 400 ms of lifetime from then
        await setExpiry(s.sid, secondStart() + 1400);
        const before = await resultCount('invalid');
        const res = await refreshWith(s.refresh);
        expectOneWait(during.sleeps);
        expect(res.status).toBe(401);
        expect(res.access ?? '').toBe('');
        expect(await resultCount('invalid')).toBe(before + 1);
      });

      it('after a wait: a whole second left after the next second starts is refreshed', async () => {
        await inFirstHalf();
        const s = await login();
        await setCutoff(new Date());
        await setExpiry(s.sid, secondStart() + 3000);
        const res = await refreshWith(s.refresh);
        expectOneWait(during.sleeps);
        expect(res.status).toBe(200);
        expect(res.access).toBeTruthy();
      });

      it('a session that expires during the wait is counted invalid, one signed out during it revoked', async () => {
        await inFirstHalf();
        const expired = await login();
        await setCutoff(new Date());
        await setExpiry(expired.sid, Date.now() + 150);
        const invalid = await resultCount('invalid');
        const revoked = await resultCount('revoked');
        expect((await refreshWith(expired.refresh)).status).toBe(401);
        expectOneWait(during.sleeps);
        expect(await resultCount('invalid')).toBe(invalid + 1);
        expect(await resultCount('revoked')).toBe(revoked);

        during.sleeps.length = 0;
        const gone = await login();
        await setCutoff(new Date());
        during.hook = async () => {
          await db.session.update({
            where: { id: gone.sid },
            data: { revokedAt: new Date(), isActive: false },
          });
        };
        expect((await refreshWith(gone.refresh)).status).toBe(401);
        expectOneWait(during.sleeps);
        expect(await resultCount('revoked')).toBe(revoked + 1);
        expect(await resultCount('invalid')).toBe(invalid + 1);
      });
    });
  }
);

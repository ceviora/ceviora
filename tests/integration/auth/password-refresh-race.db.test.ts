// @vitest-environment node
/**
 * A password change and a refresh that committed its rotation between the user update and the revocation of the
 * sessions: the access token that refresh issued (iat = the row's lastActivity, a second after the change) is still
 * refused, against a real PostgreSQL: the real PasswordService, real rows and tokens. Only `next/headers` is replaced.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/password-refresh-race.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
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
// Runs inside the password change's transaction, after the user update and before the sessions are revoked
const between = vi.hoisted(() => ({
  hook: null as null | (() => Promise<void>),
}));
vi.mock('@/app/api/_lib/auth/session-store', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/api/_lib/auth/session-store')>();
  return {
    ...real,
    revokeAllSessions: async (
      ...args: Parameters<typeof real.revokeAllSessions>
    ) => {
      const hook = between.hook;
      between.hook = null;
      if (hook) await hook();
      return real.revokeAllSessions(...args);
    },
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('password change against a refresh (PostgreSQL)', () => {
  let db: PrismaClient;
  let auth: typeof import('@/app/api/_lib/auth');
  let store: typeof import('@/app/api/_lib/auth/session-store');
  let resolution: typeof import('@/app/api/_lib/auth/user-resolution');
  let storePassword: (id: string, hash: string) => Promise<void>;

  const stamp = `${Date.now()}`;
  let userId: string;
  let email: string;
  const claims = () => ({ sub: userId, email, role: 'ADMIN' });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    auth = await import('@/app/api/_lib/auth');
    store = await import('@/app/api/_lib/auth/session-store');
    resolution = await import('@/app/api/_lib/auth/user-resolution');
    const { PasswordService } = await import('@/app/lib/auth/password');
    storePassword = (
      PasswordService as unknown as {
        storePassword: (id: string, hash: string) => Promise<void>;
      }
    ).storePassword.bind(PasswordService);
    email = `pwrace-${stamp}@example.test`;
    userId = (
      await db.user.create({
        data: { email, passwordHash: 'x', name: 'pwrace', role: 'ADMIN' },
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
    between.hook = null;
    await db.session.deleteMany({ where: { userId } });
    await db.user.update({
      where: { id: userId },
      data: { passwordChangedAt: null, tokensValidAfter: null },
    });
  });

  const login = async () => {
    jar.written.length = 0;
    await auth.setAuthCookies(claims());
    const refresh = jar.written.find(
      w => w.name.endsWith('refresh_token') && w.value
    )!.value;
    return { refresh, ...auth.verifyRefreshSession(refresh)! };
  };

  it('an access token issued by a refresh that commits between the user update and the revocation is token-revoked', async () => {
    const s = await login();
    // a refresh that waited for the next second: its rotation commits with lastActivity (= the iat) after the change
    const signedAt = new Date(Date.now() + 1500);
    let access = '';
    between.hook = async () => {
      access = auth.signAccessToken(claims(), signedAt);
      expect(
        await store.rotateSession(s.sid, s.jti, 'next-jti', signedAt)
      ).toBe(true);
    };
    await storePassword(userId, 'y');
    expect(access).not.toBe('');
    const row = await db.session.findUniqueOrThrow({ where: { id: s.sid } });
    expect(row.revokedAt).not.toBeNull();
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.passwordChangedAt!.getTime()).toBeGreaterThanOrEqual(
      signedAt.getTime()
    );
    expect(await resolution.resolveUserFromToken(access)).toMatchObject({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('without such a refresh, passwordChangedAt is the time of the change and a token from before is refused', async () => {
    await login();
    const before = Date.now();
    const old = auth.signAccessToken(claims(), new Date(before - 5000));
    await storePassword(userId, 'y');
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.passwordChangedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(user.passwordChangedAt!.getTime()).toBeLessThan(before + 1000);
    expect(await resolution.resolveUserFromToken(old)).toMatchObject({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('a second password change started during the first ends with a cut-off not before the rotation', async () => {
    const s = await login();
    const signedAt = new Date(Date.now() + 1500);
    let second: Promise<void> | null = null;
    between.hook = async () => {
      expect(
        await store.rotateSession(s.sid, s.jti, 'next-jti', signedAt)
      ).toBe(true);
      second = storePassword(userId, 'z');
    };
    await storePassword(userId, 'y');
    await second;
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.passwordChangedAt!.getTime()).toBeGreaterThanOrEqual(
      signedAt.getTime()
    );
  });

  it('the cut-off also covers a session that was revoked earlier', async () => {
    const s = await login();
    const signedAt = new Date(Date.now() + 1500);
    expect(await store.rotateSession(s.sid, s.jti, 'next-jti', signedAt)).toBe(
      true
    );
    // revoked before the change, so the change's own revocation does not touch the row
    await store.revokeSession(s.sid, userId, new Date(Date.now() - 1000));
    await storePassword(userId, 'y');
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.passwordChangedAt!.getTime()).toBeGreaterThanOrEqual(
      signedAt.getTime()
    );
    const access = auth.signAccessToken(claims(), signedAt);
    expect(await resolution.resolveUserFromToken(access)).toMatchObject({
      ok: false,
      reason: 'token-revoked',
    });
  });
});

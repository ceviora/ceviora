/**
 * Every entry point that resolves a user (verifyAuthWithBearer / verifyAuth in auth.ts, getServerSession,
 * requireRequestUser, withRBAC, the rate limiters' key) is a wrapper of resolveRequestUser
 * (app/api/_lib/auth/request-auth.ts), so the same attack input must be rejected by all of them.
 * Real tokens throughout; only the database, the lockout store and the rate limiter are mocked.
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  afterEach,
} from 'vitest';
import { NextRequest } from 'next/server';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';

const HMAC_FIXTURE = 'auth-consolidation-test-key-0123456789abcdef0123';
vi.stubEnv('JWT_SECRET', HMAC_FIXTURE);
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const FUTURE = new Date(Date.now() + 60 * 60 * 1000);
const PAST = new Date(Date.now() - 60 * 60 * 1000);
const USERS: Record<string, Record<string, unknown>> = {
  admin: {
    id: 'admin',
    email: 'admin@example.invalid',
    role: 'ADMIN',
    name: 'Admin',
    deletedAt: null,
    lockedUntil: null,
  },
  member: {
    id: 'member',
    email: 'member@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: null,
  },
  deleted: {
    id: 'deleted',
    email: 'deleted@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: PAST,
    lockedUntil: null,
  },
  locked: {
    id: 'locked',
    email: 'locked@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: FUTURE,
  },
  expiredLock: {
    id: 'expiredLock',
    email: 'expired@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: PAST,
  },
};

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
      ),
      update: vi.fn(async () => ({})),
    },
    session: { findUnique: vi.fn(async () => null) },
  },
}));
const ipLock = { locked: false };
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: async () =>
      ipLock.locked ? { isLocked: true, reason: 'ip' } : { isLocked: false },
    recordFailedAttempt: async () => undefined,
    clearLockout: async () => undefined,
  }),
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: async () => null,
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));

const cookieStore = { value: undefined as string | undefined };
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'access_token' && cookieStore.value
        ? { value: cookieStore.value }
        : undefined,
    set: () => undefined,
  }),
}));

type Auth = typeof import('@/app/api/_lib/auth');
let auth: Auth;
beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
});
afterAll(() => {
  vi.resetModules(); // do not leave this file's mocked modules cached for the next file
  vi.unstubAllEnvs();
});
afterEach(() => {
  cookieStore.value = undefined;
  vi.unstubAllEnvs();
  vi.stubEnv('JWT_SECRET', HMAC_FIXTURE);
  vi.stubEnv('JWT_REFRESH_SECRET', undefined);
});

const payload = (who: string) => ({
  sub: who,
  email: `${who}@example.invalid`,
  role: 'USER',
});
const access = (who: string) => auth.signAccessToken(payload(who));
const foreignKey = async (who: string) => {
  const jwt = (await import('jsonwebtoken')).default;
  return jwt.sign(payload(who), 'another-key-0123456789abcdef0123456789', {
    algorithm: 'HS256',
    expiresIn: '5m',
    issuer: 'ceviora',
    audience: 'ceviora-users',
  });
};

const req = (method: string, headers: Record<string, string>) =>
  new NextRequest('http://localhost:33000/api/x', {
    method,
    headers: { host: 'localhost:33000', ...headers },
  });
const bearer = (token: string, method = 'GET') =>
  req(method, { authorization: `Bearer ${token}` });
const cookie = (
  token: string,
  method = 'GET',
  extra: Record<string, string> = {}
) => req(method, { cookie: `access_token=${token}`, ...extra });

/** Each entry point as (request) => resolved user id, or null when it rejects. */
const entryPoints: Array<[string, (r: NextRequest) => Promise<string | null>]> =
  [
    [
      'verifyAuthWithBearer',
      async r => {
        try {
          return (await auth.verifyAuthWithBearer(r)).sub;
        } catch {
          return null;
        }
      },
    ],
    [
      'requireRequestUser',
      async r =>
        (
          await (
            await import('@/app/api/_lib/auth/request-auth')
          ).requireRequestUser(r)
        ).user?.id ?? null,
    ],
  ];

describe.each(entryPoints)('%s', (_name, resolve) => {
  it('resolves a valid Bearer token to the database user', async () => {
    expect(await resolve(bearer(access('admin')))).toBe('admin');
  });

  it('resolves a valid cookie on a GET', async () => {
    expect(await resolve(cookie(access('admin')))).toBe('admin');
  });

  it('rejects a request without a token', async () => {
    expect(await resolve(req('GET', {}))).toBeNull();
  });

  it('rejects an empty Bearer token', async () => {
    expect(await resolve(req('GET', { authorization: 'Bearer ' }))).toBeNull();
  });

  it('rejects a token signed with another key', async () => {
    expect(await resolve(bearer(await foreignKey('admin')))).toBeNull();
  });

  it('rejects a refresh token', async () => {
    expect(
      await resolve(bearer(signLegacyRefreshToken(payload('admin'))))
    ).toBeNull();
  });

  it('rejects a websocket token', async () => {
    expect(
      await resolve(bearer(auth.signWebSocketToken(payload('admin'))))
    ).toBeNull();
  });

  it('rejects a token for a soft-deleted user', async () => {
    expect(await resolve(bearer(access('deleted')))).toBeNull();
  });

  it('rejects a token for a locked user', async () => {
    expect(await resolve(bearer(access('locked')))).toBeNull();
  });

  it('accepts a user whose lock has expired', async () => {
    expect(await resolve(bearer(access('expiredLock')))).toBe('expiredLock');
  });

  it('rejects a token for a user that does not exist', async () => {
    expect(await resolve(bearer(access('nobody')))).toBeNull();
  });

  it('rejects a `test-` subject that is not in the database (no DB exemption)', async () => {
    expect(await resolve(bearer(access('test-someone')))).toBeNull();
  });

  it.each([
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['Sec-Fetch-Site: same-site', { 'sec-fetch-site': 'same-site' }],
    ['Origin of another port', { origin: 'http://localhost:9999' }],
    ['no fetch metadata', {}],
  ])('rejects a cookie POST with %s', async (_label, extra) => {
    expect(await resolve(cookie(access('admin'), 'POST', extra))).toBeNull();
  });

  it('accepts a same-origin cookie POST', async () => {
    expect(
      await resolve(
        cookie(access('admin'), 'POST', { 'sec-fetch-site': 'same-origin' })
      )
    ).toBe('admin');
  });

  it('accepts a Bearer POST without fetch metadata', async () => {
    expect(await resolve(bearer(access('admin'), 'POST'))).toBe('admin');
  });
});

describe('the dashboard cookie and an invalid Bearer header', () => {
  it.each(entryPoints)(
    '%s: `Bearer null` without a cookie is rejected',
    async (_name, resolve) => {
      expect(
        await resolve(req('GET', { authorization: 'Bearer null' }))
      ).toBeNull();
    }
  );

  it.each(entryPoints)(
    '%s: no Authorization header and a cookie is accepted',
    async (_name, resolve) => {
      expect(await resolve(cookie(access('admin')))).toBe('admin');
    }
  );

  it.each(entryPoints)(
    '%s: `Bearer null` plus a valid cookie is still rejected (no rescue by the cookie)',
    async (_name, resolve) => {
      expect(
        await resolve(
          req('GET', {
            authorization: 'Bearer null',
            cookie: `access_token=${access('admin')}`,
          })
        )
      ).toBeNull();
    }
  );
});

describe('opt-in development bypass', () => {
  it.each([
    ['development', { NODE_ENV: 'development' }],
    [
      'development with DEV_AUTH_BYPASS=false',
      { NODE_ENV: 'development', DEV_AUTH_BYPASS: 'false' },
    ],
    [
      'production with DEV_AUTH_BYPASS=true',
      { NODE_ENV: 'production', DEV_AUTH_BYPASS: 'true' },
    ],
    [
      'test with DEV_AUTH_BYPASS=true',
      { NODE_ENV: 'test', DEV_AUTH_BYPASS: 'true' },
    ],
  ])('is off: %s', async (_label, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const { isDevAuthBypassEnabled } =
      await import('@/app/api/_lib/auth/dev-bypass');
    expect(isDevAuthBypassEnabled()).toBe(false);
    await expect(auth.verifyAuthWithBearer(req('GET', {}))).rejects.toThrow(
      'Unauthorized'
    );
    await expect(auth.verifyAuth()).rejects.toThrow('Unauthorized');
  });

  it('is on only for NODE_ENV=development with DEV_AUTH_BYPASS=true, and only without a token', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    expect((await auth.verifyAuthWithBearer(req('GET', {}))).role).toBe(
      'ADMIN'
    );
    expect((await auth.verifyAuth()).role).toBe('ADMIN');
    // a token that is present but not valid is not "no token"
    await expect(
      auth.verifyAuthWithBearer(bearer(await foreignKey('admin')))
    ).rejects.toThrow('Unauthorized');
    // a token for a deleted user is rejected too
    await expect(
      auth.verifyAuthWithBearer(bearer(access('deleted')))
    ).rejects.toThrow('Unauthorized');
  });
});

describe('wrapper return shapes (what the callers use)', () => {
  it('verifyAuthWithBearer: { id, sub, email, role } from the database, not from the token', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    // the token claims ADMIN for an ANALYST: the database role wins
    const token = jwt.sign(
      { sub: 'member', email: 'forged@example.invalid', role: 'ADMIN' },
      HMAC_FIXTURE,
      {
        algorithm: 'HS256',
        expiresIn: '5m',
        issuer: 'ceviora',
        audience: 'ceviora-users',
      }
    );
    expect(await auth.verifyAuthWithBearer(bearer(token))).toEqual({
      id: 'member',
      sub: 'member',
      email: 'member@example.invalid',
      role: 'USER',
    });
  });

  it('verifyAuthWithBearer reads the cookie of a plain Request (the blast-radius routes rebuild the request)', async () => {
    const plain = new Request('http://localhost:33000/api/x', {
      headers: { cookie: `a=1; access_token=${access('admin')}; b=2` },
    });
    expect((await auth.verifyAuthWithBearer(plain)).sub).toBe('admin');
    const spoof = new Request('http://localhost:33000/api/x', {
      headers: { cookie: `xaccess_token=${access('admin')}` },
    });
    await expect(auth.verifyAuthWithBearer(spoof)).rejects.toThrow(
      'Unauthorized'
    );
  });

  it('verifyAuthWithBearer: a Bearer header that is not valid is not rescued by a valid cookie', async () => {
    const r = req('GET', {
      authorization: `Bearer ${await foreignKey('admin')}`,
      cookie: `access_token=${access('admin')}`,
    });
    await expect(auth.verifyAuthWithBearer(r)).rejects.toThrow('Unauthorized');
  });

  it('verifyAuth() without a request reads the cookie of the current Next.js request', async () => {
    cookieStore.value = access('admin');
    expect(await auth.verifyAuth()).toEqual({
      id: 'admin',
      sub: 'admin',
      email: 'admin@example.invalid',
      role: 'ADMIN',
    });
    cookieStore.value = undefined;
    await expect(auth.verifyAuth()).rejects.toThrow('Unauthorized');
  });

  it('verifyAuth(roles) enforces the roles (ADMIN passes a lower role, USER does not pass ADMIN)', async () => {
    cookieStore.value = access('member');
    await expect(auth.verifyAuth(['USER'])).resolves.toMatchObject({
      sub: 'member',
    });
    // authenticated but without the role: AuthError(403), not 401 (the message stays 'Unauthorized')
    await expect(auth.verifyAuth(['ADMIN'])).rejects.toMatchObject({
      message: 'Unauthorized',
      status: 403,
    });
    cookieStore.value = access('admin');
    await expect(auth.verifyAuth(['USER'])).resolves.toMatchObject({
      sub: 'admin',
    });
  });

  it('requireRequestUser: the user from the database and the role check (403)', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(
      (await requireRequestUser(bearer(access('admin')))).user
    ).toMatchObject({
      id: 'admin',
      email: 'admin@example.invalid',
      role: 'ADMIN',
      name: 'Admin',
    });
    expect(
      (await requireRequestUser(bearer(access('member')), { roles: ['USER'] }))
        .user?.id
    ).toBe('member');
    expect(
      (await requireRequestUser(bearer(access('member')), { roles: ['ADMIN'] }))
        .response?.status
    ).toBe(403);
  });

  it('a database error is not an authentication (every wrapper fails closed)', async () => {
    const { prisma } = await import('@/app/lib/prisma');
    const failing = () =>
      vi
        .mocked(prisma.user.findUnique)
        .mockRejectedValueOnce(new Error('db down'));
    failing();
    await expect(
      auth.verifyAuthWithBearer(bearer(access('admin')))
    ).rejects.toThrow('Unauthorized');
    failing();
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(
      (await requireRequestUser(bearer(access('admin')))).response?.status
    ).toBe(503);
  });
});

describe('requireRequestUser status codes', () => {
  it.each([
    ['no token', () => req('GET', {}), 401],
    [
      'a refresh token',
      () => bearer(signLegacyRefreshToken(payload('admin'))),
      401,
    ],
    ['a deleted user', () => bearer(access('deleted')), 401],
    ['a locked user', () => bearer(access('locked')), 401],
    [
      'a cross-origin cookie POST',
      () => cookie(access('admin'), 'POST', { 'sec-fetch-site': 'cross-site' }),
      403,
    ],
  ])('%s -> %i', async (_label, make, status) => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect((await requireRequestUser(make())).response?.status).toBe(status);
  });
});

/**
 * Hardening of the consolidated authentication (audit follow-up): one role check, a loopback-only development
 * bypass, 503 when the user lookup fails, one lookup per request, /api/auth/me through the same resolver, no
 * internal messages in 500 responses, 401 instead of 500 for authentication failures.
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
} from 'vitest';
import { NextRequest } from 'next/server';

const SECRET = 'auth-hardening-test-key-0123456789abcdef0123456789';
vi.stubEnv('JWT_SECRET', SECRET);
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const row = (
  id: string,
  role: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  email: `${id}@example.invalid`,
  role,
  name: null,
  deletedAt: null,
  lockedUntil: null,
  teamMembers: [],
  ...extra,
});
const USERS: Record<string, Record<string, unknown>> = {
  admin: row('admin', 'ADMIN'),
  root: row('root', 'SUPER_ADMIN'),
  member: row('member', 'USER'),
  deleted: row('deleted', 'USER', { deletedAt: new Date(Date.now() - 1000) }),
  locked: row('locked', 'USER', {
    lockedUntil: new Date(Date.now() + 3600_000),
  }),
};

const findUnique = vi.fn(
  async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
);
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: (...args: any[]) => (findUnique as any)(...args),
      update: vi.fn(async () => ({})),
    },
  },
}));
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: async () => ({ isLocked: false }),
    recordFailedAttempt: async () => undefined,
    clearLockout: async () => undefined,
  }),
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: async () => null,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));

type Auth = typeof import('@/app/api/_lib/auth');
let auth: Auth;
beforeAll(async () => {
  vi.resetModules(); // vitest runs with isolate: false: drop modules another file cached with its own mocks
  auth = await import('@/app/api/_lib/auth');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  findUnique.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('JWT_REFRESH_SECRET', undefined);
});

const access = (who: string) =>
  auth.signAccessToken({
    sub: who,
    email: `${who}@example.invalid`,
    role: 'USER',
  });
const req = (
  headers: Record<string, string> = {},
  method = 'GET',
  path = '/api/x'
) =>
  new NextRequest(`http://localhost:33000${path}`, {
    method,
    headers: { host: 'localhost:33000', ...headers },
  });
const bearer = (who: string, method = 'GET', path = '/api/x') =>
  req({ authorization: `Bearer ${access(who)}` }, method, path);

describe('hasRequiredRole: the one role check (database enum USER < ADMIN < SUPER_ADMIN)', () => {
  let hasRequiredRole: typeof import('@/app/api/_lib/auth/request-auth').hasRequiredRole;
  beforeAll(async () => {
    ({ hasRequiredRole } = await import('@/app/api/_lib/auth/request-auth'));
  });

  it.each([
    ['ADMIN', ['ADMIN'], true],
    ['SUPER_ADMIN', ['ADMIN'], true],
    ['SUPER_ADMIN', ['SUPER_ADMIN'], true],
    ['ADMIN', ['SUPER_ADMIN'], false],
    ['USER', ['ADMIN'], false],
    ['USER', ['USER'], true],
    ['ADMIN', ['USER'], true],
    ['USER', [], true],
    // names that are not in the enum are ignored; a list with none left admits nobody
    ['ADMIN', ['ANALYST'], false],
    ['ADMIN', ['ADMIN', 'ANALYST'], true],
    ['USER', ['ADMIN', 'ANALYST'], false],
    // the database stores upper case: lower case is not a role
    ['admin', ['ADMIN'], false],
    ['super_admin', ['ADMIN'], false],
    ['system', ['ADMIN'], false],
    ['ANALYST', ['ANALYST'], false],
    [undefined, ['ADMIN'], false],
    [null, ['USER'], false],
    ['', ['USER'], false],
    ['__proto__', ['USER'], false],
    ['constructor', ['USER'], false],
  ])('role %j against %j -> %s', (role, required, expected) => {
    expect(hasRequiredRole(role as string | undefined, required)).toBe(
      expected
    );
  });

  it('requireRequestUser({ roles: [ADMIN] }) is ADMIN / SUPER_ADMIN only', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(
      (await requireRequestUser(bearer('root'), { roles: ['ADMIN'] })).user?.id
    ).toBe('root');
    expect(
      (await requireRequestUser(bearer('member'), { roles: ['ADMIN'] }))
        .response?.status
    ).toBe(403);
  });
});

describe('development bypass is loopback only', () => {
  const dev = { NODE_ENV: 'development', DEV_AUTH_BYPASS: 'true' };
  const stub = (env: Record<string, string>) =>
    Object.entries(env).forEach(([k, v]) => vi.stubEnv(k, v));

  it.each([
    [
      'the server does not listen on loopback only (CEVIORA_BIND_LOOPBACK=false)',
      { ...dev, CEVIORA_BIND_LOOPBACK: 'false' },
    ],
    ['the bind address is unknown (CEVIORA_BIND_LOOPBACK unset)', { ...dev }],
    [
      'production',
      {
        NODE_ENV: 'production',
        DEV_AUTH_BYPASS: 'true',
        CEVIORA_BIND_LOOPBACK: 'true',
      },
    ],
  ])('is off when %s', async (_label, env) => {
    stub(env);
    const { isDevAuthBypassEnabled } =
      await import('@/app/api/_lib/auth/dev-bypass');
    expect(isDevAuthBypassEnabled()).toBe(false);
    await expect(auth.verifyAuthWithBearer(req())).rejects.toThrow(
      'Unauthorized'
    );
  });

  it('is on for a development server bound to loopback', async () => {
    stub({ ...dev, CEVIORA_BIND_LOOPBACK: 'true' });
    const { isDevAuthBypassEnabled } =
      await import('@/app/api/_lib/auth/dev-bypass');
    expect(isDevAuthBypassEnabled()).toBe(true);
    expect((await auth.verifyAuthWithBearer(req())).role).toBe('ADMIN');
  });

  it.each([
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['192.168.1.20', false],
    ['10.0.0.5', false],
    ['::ffff:192.168.1.20', false],
    ['127.0.0.1.evil.example', false],
    ['', false],
  ])('a socket peer %j: %s', async (address, expected) => {
    stub({ ...dev, CEVIORA_BIND_LOOPBACK: 'true' });
    const { isDevAuthBypassEnabled, isLoopbackAddress } =
      await import('@/app/api/_lib/auth/dev-bypass');
    expect(isLoopbackAddress(address)).toBe(expected);
    expect(isDevAuthBypassEnabled(address)).toBe(expected);
    const { canActAsUser, resolveAnonymousSocketIdentity } =
      await import('@/app/lib/auth/socket-identity');
    expect(
      canActAsUser({
        isAuthenticated: false,
        userId: 'dev-tester',
        remoteAddress: address,
      })
    ).toBe(expected);
    expect(
      resolveAnonymousSocketIdentity({ userId: 'dev-tester' }, address).userId
    ).toBe(expected ? 'dev-tester' : null);
  });

  it('a remote socket does not use the bypass even when the server is bound to loopback (proxy in front)', async () => {
    stub({ ...dev, CEVIORA_BIND_LOOPBACK: 'true' });
    const { resolveAnonymousSocketIdentity } =
      await import('@/app/lib/auth/socket-identity');
    expect(
      resolveAnonymousSocketIdentity({ userId: 'victim' }, '203.0.113.9').userId
    ).toBeNull();
  });

  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['::1', true],
    ['0.0.0.0', false],
    ['::', false],
    ['192.168.1.20', false],
    [undefined, false],
  ])('listen host %j is loopback: %s', async (host, expected) => {
    const { isLoopbackHost } = await import('@/app/api/_lib/auth/dev-bypass');
    expect(isLoopbackHost(host)).toBe(expected);
  });

  it('server.ts publishes the bind address and passes the peer address to the socket identity', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(
      resolve(__dirname, '../../../server.ts'),
      'utf8'
    );
    expect(source).toContain("process.env['CEVIORA_BIND_LOOPBACK']");
    expect(source).toContain('socket.handshake.address');
    expect(source).toMatch(/server\.listen\(port, \.\.\.\(bindHost/);
  });
});

describe('a failed user lookup is "unavailable" (503), not "unauthorized"', () => {
  it('resolveRequestUser reports it', async () => {
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(await resolveRequestUser(bearer('admin'))).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('requireRequestUser answers 503', async () => {
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const result = await requireRequestUser(bearer('admin'));
    expect(result.response?.status).toBe(503);
    expect(JSON.stringify(await result.response?.json())).not.toMatch(
      /db down/
    );
  });

  it('verifyAuthWithBearer throws an AuthError with status 503 (message stays Unauthorized for old callers)', async () => {
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const error = await auth
      .verifyAuthWithBearer(bearer('admin'))
      .catch(e => e);
    expect(error).toMatchObject({
      name: 'AuthError',
      status: 503,
      message: 'Unauthorized',
    });
  });

  it('requireRequestUser fails closed (503)', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    findUnique.mockRejectedValueOnce(new Error('db down'));
    expect((await requireRequestUser(bearer('admin'))).response?.status).toBe(
      503
    );
  });

  it('the development bypass does not cover a failed lookup', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(
      auth.verifyAuthWithBearer(bearer('admin'))
    ).rejects.toMatchObject({ status: 503 });
  });

  it('a cross-origin cookie is a 403 AuthError, not a 401', async () => {
    const r = req(
      {
        cookie: `access_token=${access('admin')}`,
        'sec-fetch-site': 'cross-site',
      },
      'POST'
    );
    await expect(auth.verifyAuthWithBearer(r)).rejects.toMatchObject({
      name: 'AuthError',
      status: 403,
    });
  });

  it('an unknown / deleted / invalid token is a 401 AuthError', async () => {
    await expect(
      auth.verifyAuthWithBearer(bearer('deleted'))
    ).rejects.toMatchObject({ status: 401 });
    await expect(auth.verifyAuthWithBearer(req())).rejects.toMatchObject({
      status: 401,
    });
  });
});

describe('one lookup per Request (WeakMap, no TTL cache)', () => {
  it('resolving the same Request twice queries the database once', async () => {
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const r = bearer('admin');
    await Promise.all([resolveRequestUser(r), resolveRequestUser(r)]);
    await resolveRequestUser(r);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('a new Request queries again: a lock or a deletion applies to the next request', async () => {
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    expect((await resolveRequestUser(bearer('member'))).ok).toBe(true);
    const original = USERS['member'];
    USERS['member'] = row('member', 'USER', {
      lockedUntil: new Date(Date.now() + 60_000),
    });
    try {
      expect(await resolveRequestUser(bearer('member'))).toEqual({
        ok: false,
        reason: 'user-locked',
      });
    } finally {
      USERS['member'] = original;
    }
  });

  it('a failed lookup is not remembered for that Request', async () => {
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const r = bearer('admin');
    findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await resolveRequestUser(r)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect((await resolveRequestUser(r)).ok).toBe(true);
  });
});

describe('tokens', () => {
  it('a token without exp is rejected', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const forever = jwt.sign(
      { sub: 'admin', email: 'a@example.invalid' },
      SECRET,
      {
        algorithm: 'HS256',
        issuer: 'ceviora',
        audience: 'ceviora-users',
      }
    );
    await expect(
      auth.verifyAuthWithBearer(req({ authorization: `Bearer ${forever}` }))
    ).rejects.toThrow('Unauthorized');
    expect(auth.verifyAccessToken(forever)).toBeNull();
    expect(auth.verifyAccessToken(access('admin'))?.sub).toBe('admin');
  });
});

describe('/api/auth/me resolves the user like every other entry point', () => {
  const me = (r: NextRequest) =>
    import('@/app/api/auth/me/route').then(m => m.GET(r));
  const cookie = (who: string) =>
    req({ cookie: `access_token=${access(who)}` }, 'GET', '/api/auth/me');

  it('answers for a valid user', async () => {
    const res = await me(cookie('admin'));
    expect(res.status).toBe(200);
    expect((await res.json()).user.id).toBe('admin');
  });

  it.each([
    ['a deleted user', () => cookie('deleted')],
    ['a locked user', () => cookie('locked')],
    ['a user that does not exist', () => cookie('nobody')],
    ['no token', () => req({}, 'GET', '/api/auth/me')],
    [
      'a websocket token',
      () =>
        req(
          {
            cookie: `access_token=${auth.signWebSocketToken({ sub: 'admin', email: 'a@example.invalid' })}`,
          },
          'GET',
          '/api/auth/me'
        ),
    ],
  ])('answers 401 for %s', async (_label, make) => {
    expect((await me(make())).status).toBe(401);
  });

  it('answers 503 when the lookup fails, without the internal message', async () => {
    findUnique.mockRejectedValueOnce(new Error('db down'));
    const res = await me(cookie('admin'));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toMatch(/db down/);
  });

  it('does not use the development user when the token is merely invalid', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    expect((await me(cookie('deleted'))).status).toBe(401);
  });
});

describe('Socket.IO handshake rule for the user row', () => {
  it('server.ts resolves the user with the shared resolution (same lock / deleted rule), and takes socket.data.role from the database row', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(
      resolve(__dirname, '../../../server.ts'),
      'utf8'
    );
    expect(source).toContain('authenticateSocketToken(token)');
    expect(source).toMatch(/socket\.data\.role = user\.role;/);
    expect(source).not.toMatch(/socket\.data\.role = decoded\.role/);
  });
});

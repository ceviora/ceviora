/**
 * Attack inputs for the cookie authentication added to the dashboard routes (SEC audit of the dashboard fix):
 * - SEC-1 (CSRF): a SameSite=lax cookie is still sent from another port on the same host or a sibling subdomain,
 *   so a cookie only authenticates a state-changing request from this origin. Bearer is unaffected.
 * - SEC-2: refresh and websocket tokens (same secret) must not pass as access tokens.
 * - SEC-3: no development fallback user when the token is missing.
 * - CRO-1: logout redirects with a relative Location.
 * Real tokens throughout; only the database is mocked.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';

vi.stubEnv('JWT_SECRET', 'request-auth-csrf-test-key-0123456789abcdef0123');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const USERS: Record<string, { id: string; email: string; role: string }> = {
  admin: { id: 'admin', email: 'admin@example.invalid', role: 'ADMIN' },
  root: { id: 'root', email: 'root@example.invalid', role: 'SUPER_ADMIN' },
  user: { id: 'user', email: 'user@example.invalid', role: 'USER' },
};

vi.mock('@/app/lib/prisma', () => {
  const findUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    const u = USERS[where.id];
    return u
      ? {
          ...u,
          name: null,
          deletedAt: null,
          lockedUntil: null,
          teamMembers: [],
          userPermissions: [],
        }
      : null;
  });
  return {
    prisma: {
      user: { findUnique },
      session: { findUnique: vi.fn(async () => null) },
      issueReport: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
      },
    },
  };
});
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));

type Auth = typeof import('@/app/api/_lib/auth');
let auth: Auth;
beforeAll(async () => {
  auth = await import('@/app/api/_lib/auth');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('JWT_SECRET', 'request-auth-csrf-test-key-0123456789abcdef0123');
  vi.stubEnv('JWT_REFRESH_SECRET', undefined);
});

const access = (who: keyof typeof USERS) =>
  auth.signAccessToken({
    sub: USERS[who].id,
    email: USERS[who].email,
    role: USERS[who].role,
  });

const request = (method: string, headers: Record<string, string>) =>
  new NextRequest('http://localhost:33000/api/teams', {
    method,
    headers: { host: 'localhost:33000', ...headers },
  });

describe('SEC-1: cookie auth on state-changing requests requires the same origin', () => {
  const cookie = () => ({ cookie: `access_token=${access('admin')}` });

  it.each([
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    [
      'Sec-Fetch-Site: same-site (another port / sibling subdomain)',
      { 'sec-fetch-site': 'same-site' },
    ],
    [
      'Origin of another port, no fetch metadata',
      { origin: 'http://localhost:9999' },
    ],
    ['neither Sec-Fetch-Site nor Origin', {}],
  ])('withRBAC rejects a cookie POST with %s (403)', async (_label, extra) => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const res = await withRBAC(request('POST', { ...cookie(), ...extra }));
    expect(res?.status).toBe(403);
  });

  it('withRBAC accepts a cookie POST from the same origin', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    expect(
      await withRBAC(
        request('POST', { ...cookie(), 'sec-fetch-site': 'same-origin' })
      )
    ).toBeNull();
  });

  it('withRBAC accepts a cookie GET from anywhere (reads cannot be used to change state)', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    expect(
      await withRBAC(
        request('GET', { ...cookie(), 'sec-fetch-site': 'cross-site' })
      )
    ).toBeNull();
  });

  it('withRBAC accepts a Bearer POST without fetch metadata (browsers never attach the header themselves)', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    expect(
      await withRBAC(
        request('POST', { authorization: `Bearer ${access('admin')}` })
      )
    ).toBeNull();
  });

  it('requireRequestUser answers 403 for a cross-site cookie DELETE', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const result = await requireRequestUser(
      request('DELETE', { ...cookie(), 'sec-fetch-site': 'same-site' })
    );
    expect(result.response?.status).toBe(403);
  });
});

describe('SEC-2: only access tokens are accepted', () => {
  const websocketToken = () =>
    auth.signWebSocketToken({
      sub: 'admin',
      email: USERS.admin.email,
      role: 'ADMIN',
    });
  const refreshToken = () =>
    signLegacyRefreshToken({
      sub: 'admin',
      email: USERS.admin.email,
      role: 'ADMIN',
    });

  it.each([
    ['refresh', refreshToken],
    ['websocket', websocketToken],
  ])('verifyAccessToken rejects a %s token', (_label, make) => {
    expect(auth.verifyAccessToken(make())).toBeNull();
  });

  it.each([
    ['refresh', refreshToken],
    ['websocket', websocketToken],
  ])(
    'withRBAC answers 401 for a %s token sent as Bearer',
    async (_label, make) => {
      const { withRBAC } = await import('@/app/lib/auth/rbac');
      const res = await withRBAC(
        request('GET', { authorization: `Bearer ${make()}` })
      );
      expect(res?.status).toBe(401);
    }
  );

  it('verifyAccessToken accepts an access token', () => {
    expect(auth.verifyAccessToken(access('admin'))?.sub).toBe('admin');
  });
});

describe('SEC-3: no development fallback user', () => {
  it('requireRequestUser answers 401 without a token in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const result = await requireRequestUser(request('GET', {}), {
      roles: ['ADMIN'],
    });
    expect(result.response?.status).toBe(401);
  });

  it('roles: ADMIN also admits SUPER_ADMIN and rejects USER', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const root = await requireRequestUser(
      request('GET', { authorization: `Bearer ${access('root')}` }),
      { roles: ['ADMIN'] }
    );
    const user = await requireRequestUser(
      request('GET', { authorization: `Bearer ${access('user')}` }),
      { roles: ['ADMIN'] }
    );
    expect(root.user?.id).toBe('root');
    expect(user.response?.status).toBe(403);
  });
});

describe('CRO-1: logout redirect', () => {
  it('uses a relative Location so LAN / deployed users stay on their origin', async () => {
    const { GET } = await import('@/app/api/auth/logout/route');
    const res = await GET(
      new NextRequest('http://localhost:33000/api/auth/logout', {
        headers: { host: '192.168.1.50:33000' },
      })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('/login');
  });
});

describe('requireRequestUser: cookie on a state-changing request', () => {
  const cookie = () => ({ cookie: `access_token=${access('admin')}` });

  it('accepts a same-origin cookie PUT and resolves the user from `sub`', async () => {
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const result = await requireRequestUser(
      request('PUT', { ...cookie(), 'sec-fetch-site': 'same-origin' })
    );
    expect(result.response).toBeUndefined();
    expect(result.user?.id).toBe('admin');
  });
});

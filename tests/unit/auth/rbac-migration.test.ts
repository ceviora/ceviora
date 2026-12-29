/**
 * withRBAC resolves the user with resolveRequestUser (request-auth.ts), like every
 * other entry point: a deleted or locked user is rejected, a failed user lookup is 503 (not 401), a cookie on a
 * cross-origin state-changing request is 403. authErrorResponse maps an AuthError of the throwing wrappers
 * (verifyAuth / verifyAuthWithBearer) to its own 401 / 403 / 503.
 * Real tokens throughout; only the database and the audit log are mocked.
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
import { NextRequest, NextResponse } from 'next/server';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';

const SECRET = 'rbac-migration-test-key-0123456789abcdef0123456789';
vi.stubEnv('JWT_SECRET', SECRET);
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const FUTURE = new Date(Date.now() + 60 * 60 * 1000);
const PAST = new Date(Date.now() - 60 * 60 * 1000);
const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  userPermissions: [] as unknown[],
};
const USERS: Record<string, Record<string, unknown>> = {
  admin: {
    ...base,
    id: 'admin',
    email: 'admin@example.invalid',
    role: 'ADMIN',
    teamMembers: [],
  },
  superAdmin: {
    ...base,
    id: 'superAdmin',
    email: 'super@example.invalid',
    role: 'SUPER_ADMIN',
    teamMembers: [],
  },
  member: {
    ...base,
    id: 'member',
    email: 'member@example.invalid',
    role: 'USER',
    teamMembers: [
      { teamId: 'team-1', role: 'OWNER', leftAt: null, team: { id: 'team-1' } },
      { teamId: 'team-2', role: 'OWNER', leftAt: PAST, team: { id: 'team-2' } },
    ],
  },
  deleted: {
    ...base,
    id: 'deleted',
    email: 'deleted@example.invalid',
    role: 'USER',
    deletedAt: PAST,
    teamMembers: [],
  },
  locked: {
    ...base,
    id: 'locked',
    email: 'locked@example.invalid',
    role: 'USER',
    lockedUntil: FUTURE,
    teamMembers: [],
  },
};

/** Which findUnique call (1-based) throws; 0 = none. */
const db = {
  calls: 0,
  failOn: 0,
  /** The n-th findUnique call from now on throws. */
  failCall(n: number) {
    this.calls = 0;
    this.failOn = n;
  },
};
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        db.calls += 1;
        if (db.failOn && db.calls === db.failOn)
          throw new Error('connection to server at "10.0.0.5" refused');
        return USERS[where.id] ?? null;
      }),
    },
    session: { findUnique: vi.fn(async () => null) },
  },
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
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));

type Auth = typeof import('@/app/api/_lib/auth');
let auth: Auth;
let rbac: typeof import('@/app/lib/auth/rbac');
let requestAuth: typeof import('@/app/api/_lib/auth/request-auth');

beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  rbac = await import('@/app/lib/auth/rbac');
  requestAuth = await import('@/app/api/_lib/auth/request-auth');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});
afterEach(() => {
  cookieStore.value = undefined;
  db.calls = 0;
  db.failCall(0);
});

const access = (who: string) =>
  auth.signAccessToken({
    sub: who,
    email: `${who}@example.invalid`,
    role: 'USER',
  });
const req = (
  method: string,
  headers: Record<string, string>,
  url = 'http://localhost:33000/api/x'
) =>
  new NextRequest(url, {
    method,
    headers: { host: 'localhost:33000', ...headers },
  });
const bearer = (who: string, method = 'GET') =>
  req(method, { authorization: `Bearer ${access(who)}` });
const cookie = (
  who: string,
  method = 'GET',
  extra: Record<string, string> = {}
) => req(method, { cookie: `access_token=${access(who)}`, ...extra });

describe('withRBAC', () => {
  it('lets a valid user through and attaches the user with permissions (no team memberships)', async () => {
    const r = bearer('member');
    expect(await rbac.withRBAC(r)).toBeNull();
    const user = (r as unknown as { user: rbac.AuthUser }).user;
    expect(user).toMatchObject({
      id: 'member',
      email: 'member@example.invalid',
      role: 'USER',
    });
    expect(user.permissions).toContain('team:view'); // role permissions of USER
    expect(user.permissions).not.toContain('team:manage_members'); // a team role is not a global permission (SEC-6)
    expect(user).not.toHaveProperty('teamMemberships');
  });

  it('queries the user twice per request: the resolution, then the permissions', async () => {
    db.failCall(0);
    expect(await rbac.withRBAC(bearer('member'), 'team:view')).toBeNull();
    expect(db.calls).toBe(2);
  });

  it('takes the role from the database, not from the token', async () => {
    const r = req('GET', {
      authorization: `Bearer ${auth.signAccessToken({ sub: 'member', email: 'x@example.invalid', role: 'SUPER_ADMIN' })}`,
    });
    expect(await rbac.withRBAC(r, 'system:manage')).not.toBeNull(); // USER has no system:manage
    expect((await rbac.withRBAC(r, 'system:manage'))?.status).toBe(403);
  });

  it('admits a user who has the required permission and answers 403 otherwise', async () => {
    expect(await rbac.withRBAC(bearer('admin'), 'team:view')).toBeNull();
    const denied = await rbac.withRBAC(bearer('member'), 'system:manage');
    expect(denied?.status).toBe(403);
    expect(await denied?.json()).toEqual({ error: 'Insufficient permissions' });
  });

  it('accepts the dashboard cookie on a GET and a same-origin cookie POST', async () => {
    expect(await rbac.withRBAC(cookie('admin'))).toBeNull();
    expect(
      await rbac.withRBAC(
        cookie('admin', 'POST', { 'sec-fetch-site': 'same-origin' })
      )
    ).toBeNull();
  });

  it.each([
    ['a request without a token', () => req('GET', {})],
    ['a soft-deleted user', () => bearer('deleted')],
    ['a locked user', () => bearer('locked')],
    ['a user that does not exist', () => bearer('nobody')],
    [
      'a refresh token',
      () =>
        req('GET', {
          authorization: `Bearer ${signLegacyRefreshToken({ sub: 'admin', email: 'a@example.invalid' })}`,
        }),
    ],
  ])('answers 401 for %s', async (_label, make) => {
    const res = await rbac.withRBAC(make());
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: 'Unauthorized' });
  });

  it.each([
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['Origin of another port', { origin: 'http://localhost:9999' }],
    ['no fetch metadata', {}],
  ])('answers 403 for a cookie POST with %s', async (_label, extra) => {
    const res = await rbac.withRBAC(cookie('admin', 'POST', extra));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: 'Forbidden' });
  });

  it('answers 503, not 401, when the user lookup fails, without leaking the error', async () => {
    db.failCall(1);
    const res = await rbac.withRBAC(bearer('admin'));
    expect(res?.status).toBe(503);
    expect(JSON.stringify(await res?.json())).not.toContain('10.0.0.5');
  });

  it('answers 503 when loading the permissions fails after the user was resolved', async () => {
    db.failCall(2); // 1: resolveUserFromToken, 2: permissions and team memberships
    expect((await rbac.withRBAC(bearer('admin')))?.status).toBe(503);
  });
});

describe('authErrorResponse (the catch of a route that calls verifyAuth / verifyAuthWithBearer)', () => {
  const caught = async (r: NextRequest) => {
    try {
      await auth.verifyAuthWithBearer(r);
      return null;
    } catch (error) {
      return requestAuth.authErrorResponse(error);
    }
  };

  it('keeps 403 for a cookie on a cross-origin state-changing request', async () => {
    const res = await caught(
      cookie('admin', 'POST', { 'sec-fetch-site': 'cross-site' })
    );
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: 'Forbidden' });
  });

  it('keeps 503 when the user lookup fails', async () => {
    db.failCall(1);
    const res = await caught(bearer('admin'));
    expect(res?.status).toBe(503);
    expect(await res?.json()).toEqual({
      error: 'Service temporarily unavailable',
    });
  });

  it.each([
    ['no token', () => req('GET', {})],
    ['a locked user', () => bearer('locked')],
    ['a deleted user', () => bearer('deleted')],
  ])('answers 401 for %s', async (_label, make) => {
    const res = await caught(make());
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: 'Unauthorized' });
  });

  it('is null for an error that is not an AuthError, so the route handles it as before', () => {
    expect(requestAuth.authErrorResponse(new Error('Unauthorized'))).toBeNull();
    expect(requestAuth.authErrorResponse(new TypeError('x'))).toBeNull();
    expect(requestAuth.authErrorResponse(undefined)).toBeNull();
    expect(requestAuth.authErrorResponse('Unauthorized')).toBeNull();
  });

  it.each([401, 403, 503] as const)(
    'maps AuthError(%i) to that status',
    async status => {
      expect(
        requestAuth.authErrorResponse(new requestAuth.AuthError(status))?.status
      ).toBe(status);
    }
  );

  it('requireRequestUser uses the same bodies', async () => {
    const denied = await requestAuth.requireRequestUser(bearer('member'), {
      roles: ['ADMIN'],
    });
    expect(denied.response?.status).toBe(403);
    db.failCall(1);
    expect(
      (await requestAuth.requireRequestUser(bearer('admin'))).response?.status
    ).toBe(503);
  });
});

describe('role failures are 403 (AuthError), not 401', () => {
  it('verifyAuth([roles]) throws AuthError(403) for an authenticated user without the role', async () => {
    cookieStore.value = access('member');
    await expect(auth.verifyAuth(['ADMIN'])).rejects.toMatchObject({
      name: 'AuthError',
      status: 403,
      message: 'Unauthorized',
    });
    expect(
      requestAuth.authErrorStatus(
        await auth.verifyAuth(['ADMIN']).catch(e => e)
      )
    ).toBe(403);
    cookieStore.value = access('admin');
    await expect(auth.verifyAuth(['ADMIN'])).resolves.toMatchObject({
      sub: 'admin',
    });
    cookieStore.value = undefined;
    await expect(auth.verifyAuth(['ADMIN'])).rejects.toMatchObject({
      status: 401,
    }); // no session: still 401
  });
});

/**
 * A route that calls a throwing wrapper must look at AuthError.status (authErrorResponse / authErrorStatus /
 * instanceof AuthError), or a 403 and a 503 become 401 (or 500). Every call needs its own handler: compare the
 * number of calls with the number of status-aware handlers in each file (imports and comments are not counted;
 * a call that spans lines is counted too). A new route, or a second call in a route, that does not handle it fails.
 */
describe('routes that call verifyAuth / verifyAuthWithBearer', () => {
  const root = join(process.cwd(), 'app/api');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      if (name === '__tests__' || name === 'node_modules') return [];
      return statSync(p).isDirectory()
        ? walk(p)
        : /\.tsx?$/.test(name) && !/\.test\./.test(name)
          ? [p]
          : [];
    });
  const code = (src: string) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');

  // Optional authentication: the request goes on without a user, so a failure is not an answer.
  const optional = ['app/api/_lib/middleware/rateLimiting.ts'];

  it('the counting sees multi-line calls and ignores imports and comments', () => {
    const sample = [
      "import { verifyAuthWithBearer } from '@/app/api/_lib/auth';",
      '// await verifyAuth(request)',
      '/* await verifyAuthWithBearer(request) */',
      'const a = await verifyAuthWithBearer(',
      '  request',
      ');',
    ].join('\n');
    expect(code(sample).match(CALL)).toHaveLength(1);
  });

  const CALL = /\bawait\s+verifyAuth(?:WithBearer)?\s*\(/g;
  const HANDLER =
    /authErrorResponse\s*\(|authErrorStatus\s*\(|instanceof\s+AuthError/g;

  it('every call of the throwing wrappers has a handler that keeps the status', () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const file of walk(root)) {
      const rel = file.slice(process.cwd().length + 1);
      if (rel.startsWith('app/api/_lib/auth')) continue;
      const src = code(readFileSync(file, 'utf8'));
      const calls = (src.match(CALL) ?? []).length;
      if (calls === 0 || optional.includes(rel)) continue;
      checked += 1;
      const handlers = (src.match(HANDLER) ?? []).length;
      if (handlers < calls)
        offenders.push(`${rel}: ${calls} calls, ${handlers} handlers`);
    }
    expect(checked).toBeGreaterThan(0); // the scan finds the routes (3 after the legacy CVE feature was removed)
    expect(offenders).toEqual([]);
  });
});

describe('the seed and the development bypass user', () => {
  it('prisma/seed.ts creates the admin with the id and email of DEV_BYPASS_USER', async () => {
    const { DEV_BYPASS_USER } = await import('@/app/api/_lib/auth/dev-bypass');
    const seed = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');
    expect(seed).toContain('id: DEV_BYPASS_USER.id');
    expect(seed).toContain('email: DEV_BYPASS_USER.email');
    expect(DEV_BYPASS_USER.email).toBe('admin@ceviora.local'); // the seed's upsert `where` and the docs
  });
});

describe('endpoints that are gone or disabled', () => {
  it('/api/auth/health (it echoed Authorization / Cookie and facts about JWT_SECRET) and /api/security-news/test do not exist', () => {
    expect(existsSync(join(process.cwd(), 'app/api/auth/health'))).toBe(false);
    expect(existsSync(join(process.cwd(), 'app/api/security-news/test'))).toBe(
      false
    );
  });

  it('/api/auth/rotate-jwt answers 501 to every method, with the reason, and without looking at the token', async () => {
    const route = await import('@/app/api/auth/rotate-jwt/route');
    for (const handler of [route.GET, route.POST, route.DELETE]) {
      const res = await handler();
      expect(res.status).toBe(501);
      expect((await res.json()).message).toContain('JWT_PRIVATE_KEY_FILE');
    }
  });

  it('the server no longer starts a JWT rotation scheduler', () => {
    expect(readFileSync(join(process.cwd(), 'server.ts'), 'utf8')).not.toMatch(
      /JWTRotation/
    );
    expect(
      existsSync(join(process.cwd(), 'app/lib/auth/jwtRotationScheduler.ts'))
    ).toBe(false);
  });
});

describe('requireRequestUser: failures', () => {
  it.each([
    ['a user that does not exist', () => bearer('nobody')],
    [
      'a malformed token',
      () => req('GET', { authorization: 'Bearer not.a.token' }),
    ],
  ])('rejects %s with 401', async (_label, make) => {
    const result = await requestAuth.requireRequestUser(make());
    expect(result.response?.status).toBe(401);
  });
});

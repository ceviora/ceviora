/**
 * The development auth bypass (built-in ADMIN without a token) used to be on for every NODE_ENV=development process.
 * The always-on dev server is reachable from the LAN, so it is now opt-in (DEV_AUTH_BYPASS=true).
 */
import {
  describe,
  it,
  expect,
  vi,
  afterEach,
  afterAll,
  beforeAll,
} from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('JWT_SECRET', 'dev-auth-bypass-test-key-0123456789abcdef012345');
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: async () => ({ isLocked: false }),
    recordFailedAttempt: async () => undefined,
  }),
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: async () => null,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({
        id: '46b32e5f-7db6-4a3c-aad1-e1393de1913a',
        email: 'admin@x',
        role: 'ADMIN',
        teamMembers: [],
      })),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
  },
}));

const SECRET = process.env['JWT_SECRET'] as string; // stubbed above
const signAccess = async (sub: string, secret = SECRET) => {
  const jwt = (await import('jsonwebtoken')).default;
  return jwt.sign({ sub, email: 'u@example.invalid', role: 'USER' }, secret, {
    algorithm: 'HS256',
    expiresIn: '5m',
    issuer: 'ceviora',
    audience: 'ceviora-users',
  });
};
const withToken = (token: string) =>
  new NextRequest('http://localhost:33000/api/x', {
    headers: { authorization: `Bearer ${token}` },
  });

const anonymous = () => new NextRequest('http://localhost:33000/api/x');

beforeAll(() => {
  // isolate:false: another file may have left the auth modules cached against its own prisma mock; import them fresh
  vi.resetModules();
});

afterAll(() => {
  vi.resetModules(); // routes were imported with this file's mocks; do not leave them cached for other files
  vi.unstubAllEnvs(); // the file-level JWT_SECRET stub must not leak into other files (vitest runs with isolate: false)
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('JWT_SECRET', 'dev-auth-bypass-test-key-0123456789abcdef012345');
});

describe('development auth bypass is opt-in', () => {
  describe.each([
    ['development without DEV_AUTH_BYPASS', { NODE_ENV: 'development' }],
    [
      'development with DEV_AUTH_BYPASS=false',
      { NODE_ENV: 'development', DEV_AUTH_BYPASS: 'false' },
    ],
    [
      'production with DEV_AUTH_BYPASS=true',
      { NODE_ENV: 'production', DEV_AUTH_BYPASS: 'true' },
    ],
  ])('%s', (_label, env) => {
    const stub = () =>
      Object.entries(env).forEach(([k, v]) => vi.stubEnv(k, v));

    it('verifyAuthWithBearer rejects a request without a token', async () => {
      stub();
      const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
      await expect(verifyAuthWithBearer(anonymous())).rejects.toThrow(
        'Unauthorized'
      );
    });

    it('verifyAuth (auth.ts) rejects without a token', async () => {
      stub();
      const { verifyAuth } = await import('@/app/api/_lib/auth');
      await expect(verifyAuth()).rejects.toThrow();
    });

    it('a `test-` subject is not exempt from the database check', async () => {
      stub();
      const { prisma } = await import('@/app/lib/prisma');
      vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
      const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
      await expect(
        verifyAuthWithBearer(withToken(await signAccess('test-someone')))
      ).rejects.toThrow('Unauthorized');
    });

    it('a database error fails closed (no JWT-only fallback)', async () => {
      stub();
      const { prisma } = await import('@/app/lib/prisma');
      vi.mocked(prisma.user.findUnique).mockRejectedValueOnce(
        new Error('db down')
      );
      const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
      await expect(
        verifyAuthWithBearer(
          withToken(await signAccess('46b32e5f-7db6-4a3c-aad1-e1393de1913a'))
        )
      ).rejects.toMatchObject({ status: 503 });
    });

    it('GET /api/auth/me answers 401 without a token', async () => {
      stub();
      const { GET } = await import('@/app/api/auth/me/route');
      expect((await GET(anonymous())).status).toBe(401);
    });
  });

  it('development with DEV_AUTH_BYPASS=true still gets the built-in user (explicit opt-in)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
    expect((await verifyAuthWithBearer(anonymous())).role).toBe('ADMIN');
  });

  it('a `test-` subject is not exempt from the database check even with the opt-in', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    const { prisma } = await import('@/app/lib/prisma');
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
    await expect(
      verifyAuthWithBearer(withToken(await signAccess('test-someone')))
    ).rejects.toThrow('Unauthorized');
  });

  it('a database error fails closed even with the opt-in (no JWT-only fallback)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    const { prisma } = await import('@/app/lib/prisma');
    vi.mocked(prisma.user.findUnique).mockRejectedValueOnce(
      new Error('db down')
    );
    const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
    await expect(
      verifyAuthWithBearer(
        withToken(await signAccess('46b32e5f-7db6-4a3c-aad1-e1393de1913a'))
      )
    ).rejects.toMatchObject({ status: 503 });
  });

  it('an invalid token does not fall back to the built-in user even with the opt-in (only a missing token does)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
    const forged = await signAccess(
      '46b32e5f-7db6-4a3c-aad1-e1393de1913a',
      'another-key-0123456789abcdef0123456789'
    );
    await expect(verifyAuthWithBearer(withToken(forged))).rejects.toThrow(
      'Unauthorized'
    );
  });
});

describe('JWT_SECRET has no built-in fallback', () => {
  const OLD_FIXED_SECRET =
    'dev-jwt-secret-not-for-production-ceviora-emergency-fix';

  it('in development without JWT_SECRET, a token signed with the former fixed key is rejected', async () => {
    const forged = await signAccess(
      '46b32e5f-7db6-4a3c-aad1-e1393de1913a',
      OLD_FIXED_SECRET
    );
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('JWT_SECRET', '');
    const { verifyAccessToken } = await import('@/app/api/_lib/auth');
    expect(verifyAccessToken(forged)).toBeNull();
  });

  it('signing without JWT_SECRET throws instead of using a known key', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('JWT_SECRET', '');
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    expect(() =>
      signAccessToken({ sub: 'u', email: 'u@example.invalid', role: 'USER' })
    ).toThrow(/JWT_SECRET/);
  });
});

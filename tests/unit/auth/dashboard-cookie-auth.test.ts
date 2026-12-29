/**
 * Logged-in dashboard users got 401 from many routes:
 * - access tokens had no iss / aud, but getServerSession() and verifyAuth() require issuer `ceviora` and
 *   audience `ceviora-users`;
 * - withRBAC() (and the pilot APIs) accepted only `Authorization: Bearer` and read `payload.userId`, while the
 *   dashboard authenticates with the `access_token` cookie and the user id is in `sub`.
 * These tests use real tokens from signAccessToken() and only mock the database.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { NextRequest } from 'next/server';

const HMAC_FIXTURE = 'dashboard-cookie-auth-test-key-0123456789abcdef';
vi.stubEnv('JWT_SECRET', HMAC_FIXTURE);
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const USER = {
  id: 'user-1',
  email: 'admin@example.invalid',
  role: 'ADMIN',
  name: 'Admin',
  deletedAt: null,
};

vi.mock('@/app/lib/prisma', () => {
  const user = {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === USER.id
        ? {
            ...USER,
            teamMembers: [],
            userPermissions: [],
            lockedUntil: null,
            isActive: true,
          }
        : null
    ),
  };
  return { prisma: { user, session: { findUnique: vi.fn(async () => null) } } };
});
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));

let signAccessToken: (typeof import('@/app/api/_lib/auth'))['signAccessToken'];

beforeAll(async () => {
  // vitest runs with isolate: false: a module that another test file already loaded (request-auth.ts, which
  // withRBAC and getServerSession now share) would keep that file's prisma mock
  vi.resetModules();
  ({ signAccessToken } = await import('@/app/api/_lib/auth'));
});

afterAll(() => {
  vi.resetModules(); // do not leave this file's mocked modules cached for the next file
});

const withCookie = (token: string) =>
  new NextRequest('http://localhost/api/user/settings', {
    headers: { cookie: `access_token=${token}` },
  });

describe('access tokens satisfy the strict verifiers', () => {
  it('carries issuer and audience', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const decoded = jwt.decode(
      signAccessToken({ sub: USER.id, email: USER.email, role: 'ADMIN' })
    ) as Record<string, unknown>;
    expect(decoded['iss']).toBe('ceviora');
    expect(decoded['aud']).toBe('ceviora-users');
  });
});

describe('withRBAC accepts the dashboard cookie', () => {
  it('lets a cookie-authenticated user through (returns null = continue)', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const res = await withRBAC(
      withCookie(
        signAccessToken({ sub: USER.id, email: USER.email, role: 'ADMIN' })
      )
    );
    expect(res ? await res.json() : null).toBeNull();
  });

  it('still returns 401 without any token', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const res = await withRBAC(
      new NextRequest('http://localhost/api/user/settings')
    );
    expect(res?.status).toBe(401);
  });

  it('returns 401 for a cookie signed with another key', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const forged = jwt.sign(
      { sub: USER.id, role: 'ADMIN' },
      'another-key-0123456789abcdef0123456789',
      {
        issuer: 'ceviora',
        audience: 'ceviora-users',
      }
    );
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    expect((await withRBAC(withCookie(forged)))?.status).toBe(401);
  });
});

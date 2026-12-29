// @vitest-environment node
/**
 * The user API surface after the dead-surface cleanup (unwired-and-leftovers A3, A4): `/api/user/settings` has no
 * route, and the profile route neither accepts nor returns timezone, language or avatarUrl.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const root = resolve(__dirname, '../../..');

describe('the user API surface', () => {
  it('has no /api/user/settings route', () => {
    expect(existsSync(resolve(root, 'app/api/user/settings/route.ts'))).toBe(
      false
    );
  });
});

async function loadProfile(prismaUser: Record<string, unknown>) {
  vi.resetModules();
  onTestFinished(() => {
    vi.doUnmock('@/app/lib/prisma');
    vi.doUnmock('@/app/lib/services/audit');
    vi.doUnmock('@/app/lib/auth/rbac');
    vi.doUnmock('@/app/lib/auth/password');
    vi.doUnmock('@/app/lib/auth/session-store');
  });
  vi.doMock('@/app/lib/prisma', () => ({
    prisma: {
      user: prismaUser,
      session: { findMany: vi.fn(async () => []) },
    },
  }));
  vi.doMock('@/app/lib/services/audit', () => ({
    AuditService: { logDataAccess: vi.fn(async () => undefined) },
  }));
  vi.doMock('@/app/lib/auth/password', () => ({
    PasswordService: { checkPasswordExpiry: vi.fn(async () => null) },
  }));
  vi.doMock('@/app/lib/auth/rbac', () => ({
    createProtectedHandler:
      (handler: (req: unknown) => Promise<Response>) =>
      (req: { headers: Headers }) =>
        handler(Object.assign(req, { user: { id: 'u1', permissions: [] } })),
  }));
  return import('@/app/api/user/profile/route');
}

const selectKeys = (call: unknown) =>
  Object.keys((call as { select: Record<string, boolean> }).select).sort();

describe('GET /api/user/profile', () => {
  it('selects no timezone, language or avatarUrl', async () => {
    const findUnique = vi.fn(async () => ({ id: 'u1', _count: {} }));
    const { GET } = await loadProfile({ findUnique });
    const res = await GET(
      new Request('http://localhost/api/user/profile') as never,
      undefined as never
    );
    expect(res.status).toBe(200);
    const keys = selectKeys(findUnique.mock.calls[0]![0]);
    for (const field of ['timezone', 'language', 'avatarUrl'])
      expect(keys).not.toContain(field);
    expect(keys).toContain('name');
  });
});

describe('PATCH /api/user/profile', () => {
  it('writes only the name and returns no timezone, language or avatarUrl', async () => {
    const update = vi.fn(async () => ({ id: 'u1', name: 'N' }));
    const { PATCH } = await loadProfile({ update });
    const res = await PATCH(
      new Request('http://localhost/api/user/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name: 'N',
          timezone: 'Asia/Tokyo',
          language: 'en',
          avatarUrl: 'https://example.test/a.png',
        }),
      }) as never,
      undefined as never
    );
    expect(res.status).toBe(200);
    const args = update.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(Object.keys(args.data).sort()).toEqual(['name', 'updatedAt']);
    expect(selectKeys(args)).toEqual(['email', 'id', 'name']);
  });
});

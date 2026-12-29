// @vitest-environment node
/**
 * A denied direct permission never becomes a grant (TDA-5 of PR #398): withRBAC's query reads granted rows only, and
 * computePermissions still skips a row with `granted: false`, so a looser query (a revocation read back, say) cannot
 * raise a user above the global role. The database returns the denied row here as if the query had let it through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const findUnique = vi.fn();
vi.mock('@/app/lib/prisma', () => ({ prisma: { user: { findUnique } } }));
vi.mock('@/app/api/_lib/auth/request-auth', () => ({
  resolveRequestUser: vi.fn(async () => ({ ok: true, user: { id: 'u1' } })),
  authFailureResponse: (status: number) => new Response(null, { status }),
  resolutionFailureStatus: () => 401,
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const request = () => new NextRequest('http://localhost:33000/api/x');

const userWith = (granted: boolean) => ({
  id: 'u1',
  email: 'u1@example.invalid',
  role: 'USER',
  userPermissions: [
    { granted, permission: { resource: 'system', action: 'manage' } },
  ],
});

beforeEach(() => findUnique.mockReset());

describe('withRBAC: a denied direct permission is not a grant', () => {
  it('refuses a USER with a denied system:manage row with 403', async () => {
    findUnique.mockResolvedValue(userWith(false));
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const res = await withRBAC(request(), 'system:manage');
    expect(res?.status).toBe(403);
  });

  it('the permissions of the request do not carry the denied one', async () => {
    findUnique.mockResolvedValue(userWith(false));
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const req = request();
    expect(await withRBAC(req)).toBeNull();
    const user = (req as unknown as { user: { permissions: string[] } }).user;
    expect(user.permissions).not.toContain('system:manage');
  });

  it('the same row granted does give it (the fixture reaches the check)', async () => {
    findUnique.mockResolvedValue(userWith(true));
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    expect(await withRBAC(request(), 'system:manage')).toBeNull();
  });
});

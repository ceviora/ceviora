// @vitest-environment node
/**
 * A direct permission that expires after the process started stops counting at once: withRBAC reads the user's direct
 * permissions with the time of each request, not with a time fixed when the module was imported (PR-2 of decision
 * 01a244a9; before, `userPermissionInclude` was a module constant built with `new Date()` at import time).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

/** The `expiresAt` lower bound withRBAC passed to the query of a call */
const boundOf = (call: number): Date =>
  findUnique.mock.calls[call]![0].include.userPermissions.where.OR[1].expiresAt
    .gte;

beforeEach(() => {
  findUnique.mockReset();
  findUnique.mockResolvedValue({
    id: 'u1',
    email: 'u1@example.invalid',
    role: 'USER',
    userPermissions: [],
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => vi.useRealTimers());

describe('withRBAC: the expiry of direct permissions is read at request time', () => {
  it('two requests at different times query with their own time', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    vi.setSystemTime(new Date('2026-12-05T03:00:00Z'));
    expect(await withRBAC(request())).toBeNull();
    vi.setSystemTime(new Date('2026-12-06T03:00:00Z'));
    expect(await withRBAC(request())).toBeNull();
    expect(boundOf(0)).toEqual(new Date('2026-12-05T03:00:00Z'));
    expect(boundOf(1)).toEqual(new Date('2026-12-06T03:00:00Z'));
  });

  it('the query reads only granted permissions, with no expiry or one still in force, and no team memberships', async () => {
    const { withRBAC } = await import('@/app/lib/auth/rbac');
    const now = new Date('2026-12-05T03:00:00Z');
    vi.setSystemTime(now);
    expect(await withRBAC(request())).toBeNull();
    expect(findUnique.mock.calls[0]![0].include).toEqual({
      userPermissions: {
        where: {
          granted: true,
          OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
        },
        include: { permission: true },
      },
    });
  });
});

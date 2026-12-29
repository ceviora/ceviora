/**
 * A team role is not a global permission (SEC-6). withRBAC computes the permissions of a user from the global role and
 * the direct grants only: the OWNER of a team of a global USER does not get team:manage_members (or any other team
 * permission above the USER role) on every route. What a member may do in a team is decided by each route from the
 * membership of the path's team; the memberships are not reported.
 * Real tokens and the real withRBAC; only the database and the audit log are mocked.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('JWT_SECRET', 'team-role-not-global-test-key-0123456789abcdef012');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  userPermissions: [] as unknown[],
};
const membership = (teamId: string, role: string) => ({
  teamId,
  role,
  leftAt: null,
  team: { id: teamId },
});
const USERS: Record<string, Record<string, unknown>> = {
  teamOwner: {
    ...base,
    id: 'teamOwner',
    email: 'teamOwner@example.invalid',
    role: 'USER',
    teamMembers: [membership('team-1', 'OWNER')],
  },
  teamAdmin: {
    ...base,
    id: 'teamAdmin',
    email: 'teamAdmin@example.invalid',
    role: 'USER',
    teamMembers: [membership('team-1', 'ADMIN')],
  },
  globalAdmin: {
    ...base,
    id: 'globalAdmin',
    email: 'globalAdmin@example.invalid',
    role: 'ADMIN',
    teamMembers: [],
  },
  // a direct grant is still a grant
  granted: {
    ...base,
    id: 'granted',
    email: 'granted@example.invalid',
    role: 'USER',
    userPermissions: [
      { granted: true, permission: { resource: 'team', action: 'invite' } },
    ],
    teamMembers: [],
  },
};

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
      ),
    },
    session: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined) },
}));

let auth: typeof import('@/app/api/_lib/auth');
let rbac: typeof import('@/app/lib/auth/rbac');

beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  rbac = await import('@/app/lib/auth/rbac');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const request = (who: string) =>
  new NextRequest('http://localhost:33000/api/x', {
    headers: {
      authorization: `Bearer ${auth.signAccessToken({ sub: who, email: `${who}@example.invalid`, role: 'USER' })}`,
    },
  });

describe('a team role is not a global permission', () => {
  it.each([
    'team:manage_members',
    'team:update',
    'team:delete',
    'team:invite',
    'team:manage_settings',
  ])(
    'the OWNER of a team who is a global USER is refused %s with 403',
    async permission => {
      const res = await rbac.withRBAC(request('teamOwner'), permission);
      expect(res?.status).toBe(403);
    }
  );

  it('an ADMIN of a team who is a global USER is refused team:manage_members with 403', async () => {
    const res = await rbac.withRBAC(
      request('teamAdmin'),
      'team:manage_members'
    );
    expect(res?.status).toBe(403);
  });

  it('the permissions of the request carry no team permission above the USER role, and the memberships are not reported', async () => {
    const req = request('teamOwner');
    expect(await rbac.withRBAC(req)).toBeNull();
    const user = (
      req as unknown as { user: import('@/app/lib/auth/rbac').AuthUser }
    ).user;
    expect(user.permissions).toContain('team:view');
    expect(user.permissions).not.toContain('team:update');
    expect(user.permissions).not.toContain('team:delete');
    expect(user.permissions).not.toContain('team:invite');
    expect(user).not.toHaveProperty('teamMemberships');
  });

  it('the global role and a direct grant still give their permissions', async () => {
    expect(
      await rbac.withRBAC(request('globalAdmin'), 'team:manage_members')
    ).toBeNull();
    expect(await rbac.withRBAC(request('granted'), 'team:invite')).toBeNull();
  });
});

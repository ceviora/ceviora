// @vitest-environment node
/**
 * The four management routes of a team (PATCH / DELETE /api/teams/[teamId], POST /members, PATCH /members/[memberId])
 * decide only from the membership of the path's team (SEC-6): they pass no permission to the RBAC middleware, because a
 * team role is not a global permission. A MEMBER of the team and a user with no membership are 403 (a malformed body of
 * POST /members included: the refusal comes before the body is read); an OWNER / ADMIN of the team get the same
 * answers as before.
 * Real tokens and the real withRBAC; the database, the invitation service and the member change are mocked.
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from 'vitest';
import { call, type Handler } from '../../helpers/route-call';

vi.stubEnv('JWT_SECRET', 'team-routes-membership-only-test-key-0123456789ab');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  userPermissions: [] as unknown[],
  teamMembers: [] as unknown[],
};
/** The global role of the users that are not plain USERs */
const GLOBAL_ROLE: Record<string, string> = {
  globalAdmin: 'ADMIN',
  superAdmin: 'SUPER_ADMIN',
};
const roleOf = (id: string) => GLOBAL_ROLE[id] ?? 'USER';
const user = (id: string) => ({
  ...base,
  id,
  email: `${id}@example.invalid`,
  role: roleOf(id),
});
const MEMBERSHIPS = [
  { id: 'm-owner', teamId: 'team-A', userId: 'owner', role: 'OWNER' },
  { id: 'm-admin', teamId: 'team-A', userId: 'admin', role: 'ADMIN' },
  { id: 'm-member', teamId: 'team-A', userId: 'member', role: 'MEMBER' },
  { id: 'm-viewer', teamId: 'team-A', userId: 'viewer', role: 'VIEWER' },
];

const invitations = vi.hoisted(() => ({ createInvitation: vi.fn() }));
vi.mock('@/app/lib/services/team-invitation', () => ({
  TeamInvitationService: invitations,
}));
const memberChange = vi.hoisted(() => ({ changeTeamMember: vi.fn() }));
vi.mock('@/app/lib/teams/member-change', () => memberChange);
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  team: { update: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: {
    log: vi.fn(async () => undefined),
    logTeamEvent: vi.fn(async () => undefined),
  },
}));

let auth: typeof import('@/app/api/_lib/auth');
let team: { PATCH: Handler; DELETE: Handler };
let members: { POST: Handler };
let member: { PATCH: Handler };

beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  team = (await import('@/app/api/teams/[teamId]/route')) as unknown as {
    PATCH: Handler;
    DELETE: Handler;
  };
  members =
    (await import('@/app/api/teams/[teamId]/members/route')) as unknown as {
      POST: Handler;
    };
  member =
    (await import('@/app/api/teams/[teamId]/members/[memberId]/route')) as unknown as {
      PATCH: Handler;
    };
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => user(where.id)
  );
  db.teamMember.findFirst.mockImplementation(
    async ({
      where,
    }: {
      where: {
        id?: string;
        teamId?: string;
        userId?: string;
        role?: string | { in: string[] };
      };
    }) =>
      MEMBERSHIPS.find(
        m =>
          (where.id === undefined || m.id === where.id) &&
          (where.teamId === undefined || m.teamId === where.teamId) &&
          (where.userId === undefined || m.userId === where.userId) &&
          (where.role === undefined ||
            (typeof where.role === 'string'
              ? where.role === m.role
              : where.role.in.includes(m.role)))
      ) ?? null
  );
  db.team.update.mockResolvedValue({ id: 'team-A', name: 'renamed' });
  invitations.createInvitation.mockResolvedValue({
    success: true,
    invitationId: 'inv-1',
  });
  memberChange.changeTeamMember.mockResolvedValue({
    status: 'ok',
    userId: 'member',
    fromRole: 'MEMBER',
    member: { id: 'm-member', role: 'ADMIN' },
  });
});

const bearer = (who: string) =>
  auth.signAccessToken({
    sub: who,
    email: `${who}@example.invalid`,
    role: roleOf(who) as 'USER' | 'ADMIN' | 'SUPER_ADMIN',
  });
const INVALID = { email: 'not-an-email', role: 'SUPERUSER' };

const routes = {
  'PATCH /api/teams/[teamId]': (who: string) =>
    call(team.PATCH, 'PATCH', '/api/teams/team-A', {
      bearer: bearer(who),
      body: { name: 'renamed' },
      params: { teamId: 'team-A' },
    }),
  'DELETE /api/teams/[teamId]': (who: string) =>
    call(team.DELETE, 'DELETE', '/api/teams/team-A', {
      bearer: bearer(who),
      params: { teamId: 'team-A' },
    }),
  'POST /api/teams/[teamId]/members': (who: string) =>
    call(members.POST, 'POST', '/api/teams/team-A/members', {
      bearer: bearer(who),
      body: { email: 'new@example.invalid', role: 'MEMBER' },
      params: { teamId: 'team-A' },
    }),
  'PATCH /api/teams/[teamId]/members/[memberId]': (who: string) =>
    call(member.PATCH, 'PATCH', '/api/teams/team-A/members/m-member', {
      bearer: bearer(who),
      body: { role: 'ADMIN' },
      params: { teamId: 'team-A', memberId: 'm-member' },
    }),
};

describe('a MEMBER of the team and a user with no membership', () => {
  for (const [name, run] of Object.entries(routes)) {
    it.each([
      ['a MEMBER', 'member'],
      ['a VIEWER', 'viewer'],
      ['an outsider', 'outsider'],
    ])(`${name}: %s is 403 and nothing is written`, async (_label, who) => {
      expect((await run(who)).status).toBe(403);
      expect(db.team.update).not.toHaveBeenCalled();
      expect(invitations.createInvitation).not.toHaveBeenCalled();
      expect(memberChange.changeTeamMember).not.toHaveBeenCalled();
    });
  }

  it.each([
    ['a MEMBER', 'member'],
    ['an outsider', 'outsider'],
  ])(
    'POST members with a malformed body: %s is 403, not 400 (the membership is checked before the body is read)',
    async (_label, who) => {
      const res = await call(
        members.POST,
        'POST',
        '/api/teams/team-A/members',
        {
          bearer: bearer(who),
          body: INVALID,
          params: { teamId: 'team-A' },
        }
      );
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('Not authorized to invite team members');
    }
  );

  it('POST members with a body that is not JSON is 403 for an outsider', async () => {
    const { NextRequest } = await import('next/server');
    const res = await members.POST(
      new NextRequest('http://localhost:33000/api/teams/team-A/members', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bearer('outsider')}`,
          'x-ceviora-client-ip': '198.51.100.31',
        },
        body: '{not json',
      }),
      { params: Promise.resolve({ teamId: 'team-A' }) }
    );
    expect(res.status).toBe(403);
  });
});

describe('an OWNER and an ADMIN of the team', () => {
  it('PATCH /api/teams/[teamId]: 200 for the OWNER and the ADMIN', async () => {
    for (const who of ['owner', 'admin'])
      expect((await routes['PATCH /api/teams/[teamId]'](who)).status).toBe(200);
  });

  it('DELETE /api/teams/[teamId]: 200 for the OWNER, 403 for the ADMIN (only an owner deletes)', async () => {
    expect((await routes['DELETE /api/teams/[teamId]']('owner')).status).toBe(
      200
    );
    expect((await routes['DELETE /api/teams/[teamId]']('admin')).status).toBe(
      403
    );
  });

  it('POST members: 201 for the OWNER and the ADMIN, 400 for a malformed body', async () => {
    for (const who of ['owner', 'admin'])
      expect(
        (await routes['POST /api/teams/[teamId]/members'](who)).status
      ).toBe(201);
    const res = await call(members.POST, 'POST', '/api/teams/team-A/members', {
      bearer: bearer('owner'),
      body: INVALID,
      params: { teamId: 'team-A' },
    });
    expect(res.status).toBe(400);
  });

  it('PATCH members/[memberId]: 200 for the OWNER and the ADMIN', async () => {
    for (const who of ['owner', 'admin'])
      expect(
        (await routes['PATCH /api/teams/[teamId]/members/[memberId]'](who))
          .status
      ).toBe(200);
  });
});

describe('the global role table (not members of the team)', () => {
  for (const [name, run] of Object.entries(routes)) {
    it(`${name}: a global ADMIN with no membership is 403 and nothing is written`, async () => {
      expect((await run('globalAdmin')).status).toBe(403);
      expect(db.team.update).not.toHaveBeenCalled();
      expect(invitations.createInvitation).not.toHaveBeenCalled();
      expect(memberChange.changeTeamMember).not.toHaveBeenCalled();
    });
  }

  it('POST members with a malformed body: a global ADMIN with no membership is 403, not 400', async () => {
    const res = await call(members.POST, 'POST', '/api/teams/team-A/members', {
      bearer: bearer('globalAdmin'),
      body: INVALID,
      params: { teamId: 'team-A' },
    });
    expect(res.status).toBe(403);
  });

  it.each([
    ['PATCH /api/teams/[teamId]', 200],
    ['DELETE /api/teams/[teamId]', 200],
    ['POST /api/teams/[teamId]/members', 201],
    ['PATCH /api/teams/[teamId]/members/[memberId]', 200],
  ] as const)(
    '%s: a SUPER_ADMIN who is not a member gets %i',
    async (name, status) => {
      expect((await routes[name]('superAdmin')).status).toBe(status);
    }
  );
});

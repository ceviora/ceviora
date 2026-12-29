/**
 * /api/teams/[teamId]/** go through the real withRBAC, and every handler checks the membership (and the team role)
 * itself with the teamId of the path. withRBAC used to have a `checkTeamAccess` / `teamIdParam` option that read the
 * teamId from the query string, so it never applied to these routes; it was removed. These tests pin that a user
 * who is not a member of the team is refused with 403 by the handlers, without touching the team's data.
 * Real tokens and the real withRBAC; only the database and the audit log are mocked.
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
import { NextRequest } from 'next/server';

vi.stubEnv('JWT_SECRET', 'teams-rbac-non-member-test-key-0123456789abcdef01');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  userPermissions: [] as unknown[],
};
const USERS: Record<string, Record<string, unknown>> = {
  outsider: {
    ...base,
    id: 'outsider',
    email: 'outsider@example.invalid',
    role: 'USER',
    teamMembers: [],
  },
  // an ADMIN has the team permissions by role, but is not a SUPER_ADMIN and not a member of team-A
  adminOutsider: {
    ...base,
    id: 'adminOutsider',
    email: 'admin@example.invalid',
    role: 'ADMIN',
    teamMembers: [],
  },
  insider: {
    ...base,
    id: 'insider',
    email: 'insider@example.invalid',
    role: 'USER',
    teamMembers: [
      {
        teamId: 'team-A',
        role: 'MEMBER',
        leftAt: null,
        team: { id: 'team-A' },
      },
    ],
  },
};
// A team role grants its permissions on every team (permissions are not per team): the OWNER of team-B has
// team:update / team:delete / team:invite, but is no member of team-A
const teamUser = (
  id: string,
  role: string,
  teamId: string,
  systemRole = 'USER'
) => ({
  ...base,
  id,
  email: `${id}@example.invalid`,
  role: systemRole,
  teamMembers: [{ teamId, role, leftAt: null, team: { id: teamId } }],
});
USERS['otherOwner'] = teamUser('otherOwner', 'OWNER', 'team-B');
USERS['teamAdmin'] = teamUser('teamAdmin', 'ADMIN', 'team-A');
USERS['teamOwner'] = teamUser('teamOwner', 'OWNER', 'team-A');
USERS['superAdmin'] = {
  ...base,
  id: 'superAdmin',
  email: 'super@example.invalid',
  role: 'SUPER_ADMIN',
  teamMembers: [],
};
const MEMBERSHIPS = [
  {
    id: 'm-teamAdmin',
    teamId: 'team-A',
    userId: 'teamAdmin',
    role: 'ADMIN',
    leftAt: null,
  },
  {
    id: 'm-teamOwner',
    teamId: 'team-A',
    userId: 'teamOwner',
    role: 'OWNER',
    leftAt: null,
  },
  {
    id: 'm-insider',
    teamId: 'team-A',
    userId: 'insider',
    role: 'MEMBER',
    leftAt: null,
  },
  {
    id: 'm-owner',
    teamId: 'team-A',
    userId: 'owner',
    role: 'OWNER',
    leftAt: null,
  },
];

const invitations = vi.hoisted(() => ({
  createInvitation: vi.fn(),
}));
vi.mock('@/app/lib/services/team-invitation', () => ({
  TeamInvitationService: invitations,
}));

const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  teamInvitation: { findMany: vi.fn() },
  team: { findUnique: vi.fn(), update: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: prismaMock }));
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
let teamRoute: typeof import('@/app/api/teams/[teamId]/route');
let membersRoute: typeof import('@/app/api/teams/[teamId]/members/route');
let memberRoute: typeof import('@/app/api/teams/[teamId]/members/[memberId]/route');

beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  teamRoute = await import('@/app/api/teams/[teamId]/route');
  membersRoute = await import('@/app/api/teams/[teamId]/members/route');
  memberRoute =
    await import('@/app/api/teams/[teamId]/members/[memberId]/route');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
  );
  prismaMock.teamMember.findFirst.mockImplementation(
    async ({
      where,
    }: {
      where: {
        id?: string;
        teamId?: string;
        userId?: string;
        role?: { in: string[] };
      };
    }) =>
      MEMBERSHIPS.find(
        m =>
          (where.id === undefined || m.id === where.id) &&
          (where.teamId === undefined || m.teamId === where.teamId) &&
          (where.userId === undefined || m.userId === where.userId) &&
          (where.role === undefined || where.role.in.includes(m.role))
      ) ?? null
  );
  prismaMock.teamMember.findMany.mockResolvedValue([]);
  prismaMock.teamInvitation.findMany.mockResolvedValue([]);
  invitations.createInvitation.mockResolvedValue({
    success: true,
    invitationId: 'inv-1',
  });
});

const call = (
  who: string | null,
  method = 'GET',
  url = 'http://localhost:33000/api/teams/team-A',
  body: unknown = { role: 'ADMIN' }
) =>
  new NextRequest(url, {
    method,
    headers: {
      host: 'localhost:33000',
      'content-type': 'application/json',
      ...(who
        ? {
            authorization: `Bearer ${auth.signAccessToken({ sub: who, email: `${who}@example.invalid`, role: 'ADMIN' })}`,
          }
        : {}),
    },
    ...(method === 'GET' || method === 'DELETE'
      ? {}
      : { body: JSON.stringify(body) }),
  });
const teamParams = { params: Promise.resolve({ teamId: 'team-A' }) };
const memberParams = {
  params: Promise.resolve({ teamId: 'team-A', memberId: 'm-owner' }),
};

describe('a user who is not a member of the team', () => {
  it('GET /api/teams/[teamId] is 403 and loads no team', async () => {
    const res = await teamRoute.GET(call('outsider'), teamParams);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Not authorized to view this team');
    expect(prismaMock.team.findUnique).not.toHaveBeenCalled();
  });

  it('GET /api/teams/[teamId]/members is 403 and loads no members', async () => {
    const res = await membersRoute.GET(
      call(
        'outsider',
        'GET',
        'http://localhost:33000/api/teams/team-A/members'
      ),
      teamParams
    );
    expect(res.status).toBe(403);
    expect(prismaMock.teamMember.findMany).not.toHaveBeenCalled();
  });

  it('DELETE /api/teams/[teamId]/members/[memberId] is 403 and removes nobody', async () => {
    const res = await memberRoute.DELETE(
      call('outsider', 'DELETE'),
      memberParams
    );
    expect(res.status).toBe(403);
    expect(prismaMock.teamMember.update).not.toHaveBeenCalled();
  });

  it('PATCH /api/teams/[teamId]/members/[memberId] is 403 even with the ADMIN role (not a SUPER_ADMIN)', async () => {
    const res = await memberRoute.PATCH(
      call('adminOutsider', 'PATCH'),
      memberParams
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(
      'Not authorized to manage team members'
    );
    expect(prismaMock.teamMember.update).not.toHaveBeenCalled();
  });

  it('PATCH /api/teams/[teamId] is 403 even for an OWNER of another team, and updates nothing', async () => {
    const res = await teamRoute.PATCH(
      call('otherOwner', 'PATCH', undefined, { name: 'renamed' }),
      teamParams
    );
    expect(res.status).toBe(403);
    expect(prismaMock.team.update).not.toHaveBeenCalled();
  });

  it('DELETE /api/teams/[teamId] is 403 even for an OWNER of another team, and deletes nothing', async () => {
    const res = await teamRoute.DELETE(
      call('otherOwner', 'DELETE'),
      teamParams
    );
    expect(res.status).toBe(403);
    expect(prismaMock.team.update).not.toHaveBeenCalled();
  });

  it('POST /api/teams/[teamId]/members is 403 even for an OWNER of another team, and invites nobody', async () => {
    const res = await membersRoute.POST(
      call(
        'otherOwner',
        'POST',
        'http://localhost:33000/api/teams/team-A/members',
        {
          email: 'new@example.invalid',
          role: 'MEMBER',
        }
      ),
      teamParams
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(
      'Not authorized to invite team members'
    );
    expect(invitations.createInvitation).not.toHaveBeenCalled();
  });

  it('the teamId in the query string does not matter: the one of the path decides', async () => {
    const res = await teamRoute.GET(
      call(
        'outsider',
        'GET',
        'http://localhost:33000/api/teams/team-A?teamId=team-Z'
      ),
      teamParams
    );
    expect(res.status).toBe(403);
    expect(
      prismaMock.teamMember.findFirst.mock.calls[0]?.[0].where.teamId
    ).toBe('team-A');
  });
});

describe('a member of the team, and a request without a token', () => {
  it('a member reads the members of the team', async () => {
    const res = await membersRoute.GET(
      call('insider', 'GET', 'http://localhost:33000/api/teams/team-A/members'),
      teamParams
    );
    expect(res.status).toBe(200);
    expect(prismaMock.teamMember.findMany).toHaveBeenCalled();
  });

  it('is 401 without a token', async () => {
    const res = await teamRoute.GET(call(null), teamParams);
    expect(res.status).toBe(401);
    expect(prismaMock.teamMember.findFirst).not.toHaveBeenCalled();
  });
});

describe('who can invite an OWNER (POST /api/teams/[teamId]/members)', () => {
  const invite = (who: string, role: string) =>
    membersRoute.POST(
      call(who, 'POST', 'http://localhost:33000/api/teams/team-A/members', {
        email: 'new@example.invalid',
        role,
      }),
      teamParams
    );

  it('an ADMIN of the team cannot invite an OWNER: 403, nothing is created', async () => {
    const res = await invite('teamAdmin', 'OWNER');
    expect(res.status).toBe(403);
    expect(invitations.createInvitation).not.toHaveBeenCalled();
  });

  it.each([
    ['an ADMIN of the team', 'teamAdmin', 'ADMIN'],
    ['an ADMIN of the team', 'teamAdmin', 'MEMBER'],
    ['an OWNER of the team', 'teamOwner', 'OWNER'],
    ['a SUPER_ADMIN', 'superAdmin', 'OWNER'],
  ])('%s (%s) can invite a %s (201)', async (_label, who, role) => {
    const res = await invite(who, role);
    expect(res.status).toBe(201);
    expect(invitations.createInvitation).toHaveBeenCalledWith(
      'team-A',
      'new@example.invalid',
      who,
      expect.objectContaining({ role })
    );
  });
});

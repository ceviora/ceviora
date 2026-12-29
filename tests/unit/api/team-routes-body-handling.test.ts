// @vitest-environment node
/**
 * The bodies of the team management routes: create, PATCH team, POST members and PATCH member read at most 64 KiB (413);
 * create and PATCH team cap `description` (400); a body that is not JSON is a 400 (not a 500), while a
 * SyntaxError thrown after the body was read stays a 500; a PATCH writes exactly the fields it was sent; a team that
 * createInvitation reports as not found is a 404 on POST members. Nothing is written on a refusal.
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
import { isLiveTeam } from '@/app/lib/teams/is-live-team';
import type { Handler } from '../../helpers/route-call';

vi.stubEnv('JWT_SECRET', 'team-routes-body-handling-test-key-0123456789abcd');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const invitations = vi.hoisted(() => ({ createInvitation: vi.fn() }));
vi.mock('@/app/lib/services/team-invitation', () => ({
  TeamInvitationService: invitations,
}));
const memberChange = vi.hoisted(() => ({ changeTeamMember: vi.fn() }));
vi.mock('@/app/lib/teams/member-change', () => memberChange);
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  team: { update: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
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
let teams: { POST: Handler };
let team: { PATCH: Handler };
let members: { POST: Handler };
let member: { PATCH: Handler };

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  teams = (await import('@/app/api/teams/route')) as unknown as {
    POST: Handler;
  };
  team = (await import('@/app/api/teams/[teamId]/route')) as unknown as {
    PATCH: Handler;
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
  db.user.findUnique.mockResolvedValue({
    id: 'owner',
    name: null,
    email: 'owner@example.invalid',
    role: 'USER',
    deletedAt: null,
    lockedUntil: null,
    userPermissions: [],
    teamMembers: [],
  });
  db.teamMember.findFirst.mockResolvedValue({ id: 'm-owner', role: 'OWNER' });
  db.team.update.mockResolvedValue({ id: 'team-A' });
  db.team.findUnique.mockResolvedValue(null);
  db.team.create.mockResolvedValue({ id: 'team-new', name: 'n', slug: 's' });
  memberChange.changeTeamMember.mockResolvedValue({ status: 'ok' });
});

const send = (
  handler: Handler,
  path: string,
  method: string,
  body: string,
  params: Record<string, string>
) =>
  handler(
    new NextRequest(`http://localhost:33000${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-ceviora-client-ip': '198.51.100.40',
        authorization: `Bearer ${auth.signAccessToken({ sub: 'owner', email: 'owner@example.invalid', role: 'USER' })}`,
      },
      body,
    }),
    { params: Promise.resolve(params) }
  );
const patchTeam = (body: unknown) =>
  send(
    team.PATCH,
    '/api/teams/team-A',
    'PATCH',
    typeof body === 'string' ? body : JSON.stringify(body),
    { teamId: 'team-A' }
  );

describe('PATCH /api/teams/[teamId] body', () => {
  it('a normal update is 200', async () => {
    expect(
      (await patchTeam({ name: 'renamed', description: 'd' })).status
    ).toBe(200);
  });

  it('a body over 64 KiB is 413 and nothing is written', async () => {
    const res = await patchTeam(
      JSON.stringify({ description: 'x'.repeat(70 * 1024) })
    );
    expect(res.status).toBe(413);
    expect(db.team.update).not.toHaveBeenCalled();
  });

  it('a description over 2000 characters is 400 and nothing is written', async () => {
    expect((await patchTeam({ description: 'x'.repeat(2001) })).status).toBe(
      400
    );
    expect(db.team.update).not.toHaveBeenCalled();
  });

  it('a description of 2000 characters is accepted', async () => {
    expect((await patchTeam({ description: 'x'.repeat(2000) })).status).toBe(
      200
    );
  });

  it('a body that is not JSON is 400, not 500', async () => {
    const res = await patchTeam('{not json');
    expect(res.status).toBe(400);
    expect(db.team.update).not.toHaveBeenCalled();
  });
});

describe('a body that is not JSON', () => {
  it('POST members is 400 and invites nobody', async () => {
    const res = await send(
      members.POST,
      '/api/teams/team-A/members',
      'POST',
      '{not json',
      { teamId: 'team-A' }
    );
    expect(res.status).toBe(400);
    expect(invitations.createInvitation).not.toHaveBeenCalled();
  });

  it('PATCH member is 400 and changes nobody', async () => {
    const res = await send(
      member.PATCH,
      '/api/teams/team-A/members/m-1',
      'PATCH',
      '{not json',
      { teamId: 'team-A', memberId: 'm-1' }
    );
    expect(res.status).toBe(400);
    expect(memberChange.changeTeamMember).not.toHaveBeenCalled();
  });
});

describe('POST members: a team that is not live', () => {
  it('createInvitation answering Team not found is a 404', async () => {
    invitations.createInvitation.mockResolvedValue({
      success: false,
      error: 'Team not found',
    });
    const res = await send(
      members.POST,
      '/api/teams/team-A/members',
      'POST',
      JSON.stringify({ email: 'new@example.invalid', role: 'MEMBER' }),
      { teamId: 'team-A' }
    );
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Team not found');
  });
});

describe('isLiveTeam', () => {
  it.each([
    [{ isActive: true, deletedAt: null }, true],
    [{ isActive: false, deletedAt: null }, false],
    [{ isActive: true, deletedAt: new Date() }, false],
  ])('%j is %s', (team, live) => {
    expect(isLiveTeam(team)).toBe(live);
  });
});

const over64KiB = JSON.stringify({ description: 'x'.repeat(70 * 1024) });

describe('PATCH /api/teams/[teamId] writes what it was sent', () => {
  it('a Japanese name, a description reach team.update unchanged', async () => {
    const sent = {
      name: '開発チーム（東京）',
      description: '秘密の失効を担当する',
    };
    expect((await patchTeam(sent)).status).toBe(200);
    expect(db.team.update).toHaveBeenCalledTimes(1);
    const { where, data } = db.team.update.mock.calls[0]![0];
    expect(where).toEqual({ id: 'team-A' });
    expect(data).toMatchObject(sent);
    expect(data.isActive).toBeUndefined();
  });
});

describe('a SyntaxError after the body was read is a server error, not the caller input', () => {
  it('PATCH team: team.update throwing SyntaxError is 500', async () => {
    db.team.update.mockRejectedValue(new SyntaxError('stored JSON'));
    expect((await patchTeam({ name: 'renamed' })).status).toBe(500);
  });

  it('POST members: createInvitation throwing SyntaxError is 500', async () => {
    invitations.createInvitation.mockRejectedValue(new SyntaxError('x'));
    const res = await send(
      members.POST,
      '/api/teams/team-A/members',
      'POST',
      JSON.stringify({ email: 'new@example.invalid', role: 'MEMBER' }),
      { teamId: 'team-A' }
    );
    expect(res.status).toBe(500);
  });

  it('PATCH member: changeTeamMember throwing SyntaxError is 500', async () => {
    memberChange.changeTeamMember.mockRejectedValue(new SyntaxError('x'));
    const res = await send(
      member.PATCH,
      '/api/teams/team-A/members/m-1',
      'PATCH',
      JSON.stringify({ role: 'ADMIN' }),
      { teamId: 'team-A', memberId: 'm-1' }
    );
    expect(res.status).toBe(500);
  });
});

describe('a body over 64 KiB on the member routes', () => {
  it('POST members is 413 and invites nobody', async () => {
    const res = await send(
      members.POST,
      '/api/teams/team-A/members',
      'POST',
      over64KiB,
      { teamId: 'team-A' }
    );
    expect(res.status).toBe(413);
    expect(invitations.createInvitation).not.toHaveBeenCalled();
  });

  it('PATCH member is 413 and changes nobody', async () => {
    const res = await send(
      member.PATCH,
      '/api/teams/team-A/members/m-1',
      'PATCH',
      over64KiB,
      { teamId: 'team-A', memberId: 'm-1' }
    );
    expect(res.status).toBe(413);
    expect(memberChange.changeTeamMember).not.toHaveBeenCalled();
  });
});

describe('POST /api/teams body (the same caps as PATCH)', () => {
  const create = (body: unknown) =>
    send(
      teams.POST,
      '/api/teams',
      'POST',
      typeof body === 'string' ? body : JSON.stringify(body),
      {}
    );
  const valid = { name: 'New team', slug: 'new-team' };
  beforeEach(() => {
    db.user.findUnique.mockResolvedValue({
      id: 'owner',
      name: null,
      email: 'owner@example.invalid',
      role: 'ADMIN', // team:create
      deletedAt: null,
      lockedUntil: null,
      userPermissions: [],
      teamMembers: [],
    });
  });

  it('a valid body is 201', async () => {
    expect((await create(valid)).status).toBe(201);
    expect(db.team.create).toHaveBeenCalledTimes(1);
  });

  it('a body over 64 KiB is 413 and nothing is created', async () => {
    expect((await create(over64KiB)).status).toBe(413);
    expect(db.team.create).not.toHaveBeenCalled();
  });

  it('a description over 2000 characters is 400 and nothing is created', async () => {
    expect(
      (await create({ ...valid, description: 'x'.repeat(2001) })).status
    ).toBe(400);
    expect(db.team.create).not.toHaveBeenCalled();
  });

  it('a body that is not JSON is 400, not 500', async () => {
    expect((await create('{not json')).status).toBe(400);
    expect(db.team.create).not.toHaveBeenCalled();
  });
});

describe('a team has no settings: they are not accepted, written or returned', () => {
  const settings = { a: 'x'.repeat(17 * 1024) };
  const createTeam = (body: unknown) =>
    send(teams.POST, '/api/teams', 'POST', JSON.stringify(body), {});
  // A global ADMIN (team:create); called first in each test (no hook of its own in this block)
  const asAdmin = () =>
    db.user.findUnique.mockResolvedValue({
      id: 'owner',
      name: null,
      email: 'owner@example.invalid',
      role: 'ADMIN',
      deletedAt: null,
      lockedUntil: null,
      userPermissions: [],
      teamMembers: [],
    });

  it('PATCH with a small settings and a name is 200 and writes no settings', async () => {
    asAdmin();
    const res = await patchTeam({ name: 'renamed', settings: { k: 1 } });
    expect(res.status).toBe(200);
    const { data } = db.team.update.mock.calls[0]![0];
    expect(data.name).toBe('renamed');
    expect('settings' in data).toBe(false);
  });

  it('PATCH with a 17 KiB settings is 200 and writes no settings', async () => {
    asAdmin();
    expect((await patchTeam({ name: 'renamed', settings })).status).toBe(200);
    const { data } = db.team.update.mock.calls[0]![0];
    expect('settings' in data).toBe(false);
  });

  it('POST with a 17 KiB settings is 201 and writes no settings', async () => {
    asAdmin();
    expect(
      (await createTeam({ name: 'New team', slug: 'new-team', settings }))
        .status
    ).toBe(201);
    const { data } = db.team.create.mock.calls[0]![0];
    expect('settings' in data).toBe(false);
  });

  it('the audit event carries no settings', async () => {
    asAdmin();
    const { AuditService } = await import('@/app/lib/services/audit');
    await patchTeam({ name: 'renamed', settings: { k: 1 } });
    const patchCall = vi.mocked(AuditService.logTeamEvent).mock.calls[0]!;
    expect(JSON.stringify(patchCall)).not.toContain('settings');
    vi.mocked(AuditService.logTeamEvent).mockClear();
    await createTeam({ name: 'New team', slug: 'new-team', settings });
    const createCall = vi.mocked(AuditService.logTeamEvent).mock.calls[0]!;
    expect(JSON.stringify(createCall)).not.toContain('settings');
  });

  it('no part of the create and update queries names settings (the column is gone)', async () => {
    asAdmin();
    await patchTeam({ name: 'renamed', settings });
    await createTeam({ name: 'New team', slug: 'new-team', settings });
    for (const call of [db.team.update, db.team.create]) {
      expect(call).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(call.mock.calls[0]![0])).not.toContain('settings');
    }
  });
});

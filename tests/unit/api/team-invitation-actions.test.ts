// @vitest-environment node
/**
 * DELETE /api/teams/[teamId]/invitations/[invitationId] (cancel) and POST .../resend: the real route, the real RBAC and
 * the real service over a mocked database. 401 without a session, 403 for someone who does not manage the team (before
 * the invitation is read) and for an ADMIN who touches an invitation to the OWNER role, 404 for an invitation of another
 * team or one that does not exist, 409 for one that is no longer pending, 200 otherwise.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { call, type Handler } from '../../helpers/route-call';

vi.stubEnv('JWT_SECRET', 'team-invitation-actions-test-key-0123456789abcdef');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);
vi.stubEnv('APP_URL', 'https://app.example.test');
vi.stubEnv('NEXT_PUBLIC_APP_URL', '');

const base = {
  name: 'Someone',
  deletedAt: null,
  lockedUntil: null,
  userPermissions: [] as unknown[],
  teamMembers: [] as unknown[],
};
const USERS: Record<string, { id: string; role: string }> = {
  superAdmin: { id: 'superAdmin', role: 'SUPER_ADMIN' },
  owner: { id: 'owner', role: 'USER' },
  admin: { id: 'admin', role: 'USER' },
  member: { id: 'member', role: 'USER' },
  outsider: { id: 'outsider', role: 'USER' },
};
/** The role each person has in team-A (an outsider has none) */
const MEMBERSHIP: Record<string, string> = {
  owner: 'OWNER',
  admin: 'ADMIN',
  member: 'MEMBER',
};

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  teamInvitation: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
const logTeamEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { log: vi.fn(async () => undefined), logTeamEvent },
}));
const sendTeamInvitation = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation },
}));

let auth: typeof import('@/app/api/_lib/auth');
let cancel: { DELETE: Handler };
let resend: { POST: Handler };

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  cancel =
    (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/route')) as unknown as {
      DELETE: Handler;
    };
  resend =
    (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/resend/route')) as unknown as {
      POST: Handler;
    };
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const invitation = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  teamId: 'team-A',
  email: 'invitee@example.test',
  role: 'MEMBER',
  status: 'PENDING',
  invitedById: 'owner',
  team: { name: 'Team A' },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => {
      const who = USERS[where.id];
      return who
        ? { ...base, ...who, email: `${who.id}@example.invalid` }
        : null;
    }
  );
  db.teamMember.findFirst.mockImplementation(
    async ({ where }: { where: { teamId: string; userId: string } }) => {
      const role =
        where.teamId === 'team-A' ? MEMBERSHIP[where.userId] : undefined;
      return role ? { id: `m-${where.userId}`, role } : null;
    }
  );
  db.teamInvitation.findUnique.mockResolvedValue(invitation());
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.update.mockResolvedValue({});
  sendTeamInvitation.mockResolvedValue({ success: true });
});

const token = (who: string) =>
  auth.signAccessToken({
    sub: who,
    email: `${who}@example.invalid`,
    role: USERS[who]!.role,
  });
const del = (who: string | null, teamId = 'team-A', id = 'inv-1') =>
  call(cancel.DELETE, 'DELETE', `/api/teams/${teamId}/invitations/${id}`, {
    ...(who ? { bearer: token(who) } : {}),
    params: { teamId, invitationId: id },
    allowEmptyBody: true,
  });
const post = (who: string | null, teamId = 'team-A', id = 'inv-1') =>
  call(resend.POST, 'POST', `/api/teams/${teamId}/invitations/${id}/resend`, {
    ...(who ? { bearer: token(who) } : {}),
    params: { teamId, invitationId: id },
    allowEmptyBody: true,
  });

describe.each([
  ['cancel', del],
  ['resend', post],
] as const)('%s: who may', (name, act) => {
  it('401 without a session, and nothing is read or changed', async () => {
    expect((await act(null)).status).toBe(401);
    expect(db.teamInvitation.findUnique).not.toHaveBeenCalled();
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it.each(['member', 'outsider'])(
    '403 for %s, before the invitation is read',
    async who => {
      expect((await act(who)).status).toBe(403);
      expect(db.teamInvitation.findUnique).not.toHaveBeenCalled();
      expect(db.teamInvitation.update).not.toHaveBeenCalled();
      expect(sendTeamInvitation).not.toHaveBeenCalled();
    }
  );

  it('403 for an ADMIN on an invitation to the OWNER role; the OWNER may', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({ role: 'OWNER' })
    );
    const refused = await act('admin');
    expect(refused.status).toBe(403);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
    expect(sendTeamInvitation).not.toHaveBeenCalled();
    expect((await act('owner')).status).toBe(200);
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
  });

  it.each(['owner', 'admin', 'superAdmin'])(
    '200 for %s on an invitation to the MEMBER role',
    async who => {
      expect((await act(who)).status).toBe(200);
      expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
      const arg = db.teamInvitation.update.mock.calls[0]![0];
      expect(arg.where).toEqual({ id: 'inv-1', status: 'PENDING' });
    }
  );

  it('404 for an invitation that does not exist', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(null);
    expect((await act('owner')).status).toBe(404);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it('404 for an invitation of another team (the id of team-B in the path of team-A)', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({ teamId: 'team-B' })
    );
    expect((await act('owner')).status).toBe(404);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
    expect(sendTeamInvitation).not.toHaveBeenCalled();
  });

  it.each(['ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED'])(
    '409 for a %s invitation',
    async status => {
      db.teamInvitation.findUnique.mockResolvedValue(invitation({ status }));
      expect((await act('owner')).status).toBe(409);
      expect(db.teamInvitation.update).not.toHaveBeenCalled();
    }
  );

  it('409 when it was closed between the read and the update (P2025), and nothing is audited', async () => {
    db.teamInvitation.update.mockRejectedValue(
      Object.assign(new Error('gone'), { code: 'P2025' })
    );
    expect((await act('owner')).status).toBe(409);
    expect(logTeamEvent).not.toHaveBeenCalled();
  });

  it(`${name} says nothing of a database failure`, async () => {
    db.teamInvitation.update.mockRejectedValue(new Error('relation "x" broke'));
    const res = await act('owner');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/relation/);
  });
});

describe('cancel', () => {
  it('closes the invitation as CANCELLED and audits it by the canceller, without the address', async () => {
    expect((await del('admin')).status).toBe(200);
    expect(db.teamInvitation.update).toHaveBeenCalledWith({
      where: { id: 'inv-1', status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_CANCELLED',
      'admin',
      'team-A',
      { invitationId: 'inv-1' },
      expect.any(String)
    );
    expect(JSON.stringify(logTeamEvent.mock.calls)).not.toContain(
      'invitee@example.test'
    );
  });
});

describe('resend', () => {
  it('rotates the token and makes the resender the inviter in the same update', async () => {
    expect((await post('admin')).status).toBe(200);
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
    const arg = db.teamInvitation.update.mock.calls[0]![0];
    expect(arg.where).toEqual({ id: 'inv-1', status: 'PENDING' });
    expect(arg.data.token).toMatch(/^sha256:/);
    expect(arg.data.invitedById).toBe('admin');
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_SENT',
      'admin',
      'team-A',
      {
        invitationId: 'inv-1',
        role: 'MEMBER',
        resent: true,
      },
      expect.any(String)
    );
  });

  it('a mail that fails is a 503 and the row is not changed', async () => {
    sendTeamInvitation.mockResolvedValue({ success: false });
    const res = await post('owner');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('INVITATION_MAIL_FAILED');
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });
});

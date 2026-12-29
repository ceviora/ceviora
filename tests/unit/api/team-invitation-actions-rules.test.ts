// @vitest-environment node
/**
 * The rules of cancelling and resending beyond who may (team-invitation-actions.test.ts): the audit row names a person
 * who acts from outside the team, a second resend within five minutes is a 429 with Retry-After, another pending
 * invitation of the address and a team that is off or deleted refuse the resend, the permission is judged before the
 * status, two resends of one invitation at once are not both run, and the catch of the routes answers 500 / 503 without
 * the inside of the error.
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

vi.stubEnv('JWT_SECRET', 'team-invitation-rules-test-key-0123456789abcdef012');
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
};
const MEMBERSHIP: Record<string, string> = { owner: 'OWNER' };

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
let service: typeof import('@/app/lib/services/team-invitation');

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
  service = await import('@/app/lib/services/team-invitation');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const MINUTE = 60_000;
const invitation = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  teamId: 'team-A',
  email: 'invitee@example.test',
  role: 'MEMBER',
  status: 'PENDING',
  invitedById: 'owner',
  createdAt: new Date(Date.now() - 60 * MINUTE),
  updatedAt: new Date(Date.now() - 60 * MINUTE),
  team: { name: 'Team A', isActive: true, deletedAt: null },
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
const del = (who: string) =>
  call(cancel.DELETE, 'DELETE', '/api/teams/team-A/invitations/inv-1', {
    bearer: token(who),
    params: { teamId: 'team-A', invitationId: 'inv-1' },
    allowEmptyBody: true,
  });
const post = (who: string) =>
  call(resend.POST, 'POST', '/api/teams/team-A/invitations/inv-1/resend', {
    bearer: token(who),
    params: { teamId: 'team-A', invitationId: 'inv-1' },
    allowEmptyBody: true,
  });

describe('the audit row of a person acting from outside the team', () => {
  it('a SUPER_ADMIN who is not a member: actingAs and the address, for both actions, and no e-mail address', async () => {
    expect((await del('superAdmin')).status).toBe(200);
    expect((await post('superAdmin')).status).toBe(200);
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_CANCELLED',
      'superAdmin',
      'team-A',
      { invitationId: 'inv-1', actingAs: 'SUPER_ADMIN' },
      expect.any(String)
    );
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_SENT',
      'superAdmin',
      'team-A',
      {
        invitationId: 'inv-1',
        role: 'MEMBER',
        resent: true,
        actingAs: 'SUPER_ADMIN',
      },
      expect.any(String)
    );
    expect(JSON.stringify(logTeamEvent.mock.calls)).not.toContain(
      'invitee@example.test'
    );
  });

  it('a member of the team has no actingAs', async () => {
    await del('owner');
    expect(JSON.stringify(logTeamEvent.mock.calls)).not.toContain('actingAs');
  });
});

describe('resend: one invitation, one resend in five minutes', () => {
  it('a resend after a resend (updatedAt well after createdAt, a minute ago) is a 429 with Retry-After', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({
        createdAt: new Date(Date.now() - 60 * MINUTE),
        updatedAt: new Date(Date.now() - 1 * MINUTE),
      })
    );
    const res = await post('owner');
    expect(res.status).toBe(429);
    const wait = Number(res.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(200);
    expect(wait).toBeLessThanOrEqual(240);
    expect(sendTeamInvitation).not.toHaveBeenCalled();
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it('five minutes later it goes through', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({ updatedAt: new Date(Date.now() - 6 * MINUTE) })
    );
    expect((await post('owner')).status).toBe(200);
  });

  it.each([
    ['3 seconds after createdAt (a resend happened): 429', 3_000, 429],
    ['1 second after createdAt (never resent): 200', 1_000, 200],
  ])(
    'the 2-second edge, createdAt an hour ago, updatedAt %s',
    async (_n, gap, status) => {
      // createdAt an hour ago would put updatedAt past the five minutes: keep the gap and move both to a minute ago
      const createdAt = new Date(Date.now() - 60 * MINUTE);
      const shift = 59 * MINUTE;
      db.teamInvitation.findUnique.mockResolvedValue(
        invitation({
          createdAt: new Date(createdAt.getTime() + shift),
          updatedAt: new Date(createdAt.getTime() + shift + gap),
        })
      );
      expect((await post('owner')).status).toBe(status);
    }
  );

  it('the first resend of a fresh invitation (updatedAt = createdAt) is not held', async () => {
    const now = new Date();
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({ createdAt: now, updatedAt: now })
    );
    expect((await post('owner')).status).toBe(200);
  });
});

describe('resend: refusals before anything is sent', () => {
  it('another pending invitation of the same address in the team is a 409', async () => {
    db.teamInvitation.findFirst.mockResolvedValue({ id: 'inv-2' });
    const res = await post('owner');
    expect(res.status).toBe(409);
    expect(sendTeamInvitation).not.toHaveBeenCalled();
    const where = db.teamInvitation.findFirst.mock.calls[0]![0].where;
    expect(where).toMatchObject({
      teamId: 'team-A',
      email: 'invitee@example.test',
      status: 'PENDING',
      id: { not: 'inv-1' },
    });
  });

  it.each([
    ['off', { isActive: false, deletedAt: null }],
    ['deleted', { isActive: true, deletedAt: new Date() }],
  ])(
    'a team that is %s: the invitation is not found (404)',
    async (_n, team) => {
      db.teamInvitation.findUnique.mockResolvedValue(
        invitation({ team: { name: 'Team A', ...team } })
      );
      const res = await post('owner');
      expect(res.status).toBe(404);
      expect(sendTeamInvitation).not.toHaveBeenCalled();
    }
  );

  it('the permission is judged before the status: a closed invitation is a 403 for someone who may not, a 409 for who may', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(
      invitation({ status: 'CANCELLED', role: 'OWNER' })
    );
    // an ADMIN may not touch an OWNER invitation: 403, not "no longer pending"
    MEMBERSHIP['adminX'] = 'ADMIN';
    expect(
      await service.TeamInvitationService.resendInvitation('inv-1', 'adminX', {
        teamId: 'team-A',
        globalRole: 'USER',
      })
    ).toEqual({ success: false, error: 'Insufficient permissions' });
    expect(
      (
        await service.TeamInvitationService.resendInvitation('inv-1', 'owner', {
          teamId: 'team-A',
          globalRole: 'USER',
        })
      ).error
    ).toBe('Can only resend pending invitations');
    delete MEMBERSHIP['adminX'];
  });
});

describe('resend: two at once', () => {
  it('the second request for the same invitation, while the first is in the mail, is a 409 and sends nothing', async () => {
    let release: () => void = () => undefined;
    sendTeamInvitation.mockImplementation(
      () =>
        new Promise(resolve => {
          release = () => resolve({ success: true });
        })
    );
    const first = post('owner');
    await vi.waitFor(() => expect(sendTeamInvitation).toHaveBeenCalledTimes(1));
    const second = await post('owner');
    expect(second.status).toBe(409);
    expect(sendTeamInvitation).toHaveBeenCalledTimes(1);
    release();
    expect((await first).status).toBe(200);
    // the lock is gone: a later resend runs again
    sendTeamInvitation.mockResolvedValue({ success: true });
    expect((await post('owner')).status).toBe(200);
  });
});

describe('the catch of the routes', () => {
  it.each([
    ['cancel', del],
    ['resend', post],
  ] as const)(
    '%s: a failing database is a 500 with no inside',
    async (_n, act) => {
      // the membership read of the route (before the service) throws
      db.teamMember.findFirst.mockRejectedValue(
        new Error('relation "x" broke')
      );
      const res = await act('owner');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(/relation/);
    }
  );

  it.each([
    ['cancel', del],
    ['resend', post],
  ] as const)(
    '%s: a database timeout is a 503 with Retry-After',
    async (_n, act) => {
      db.teamMember.findFirst.mockRejectedValue(
        Object.assign(
          new Error('canceling statement due to statement timeout'),
          {
            meta: { driverAdapterError: { cause: { code: '57014' } } },
          }
        )
      );
      const res = await act('owner');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('DB_TIMEOUT');
      expect(res.headers.get('retry-after')).toBe('5');
    }
  );
});

/** createInvitation does not invite into a team that is deleted or stopped (PR #390 TPA-8): `Team not found`, nothing is created or sent */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
};
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
const sendTeamInvitation = vi.fn(async () => ({ success: true }));
vi.mock('@/app/lib/services/email', () => ({
  EmailService: {
    sendTeamInvitation: (...a: unknown[]) => (sendTeamInvitation as any)(...a),
  },
}));
const logTeamEvent = vi.fn(async () => undefined);
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: {
    logTeamEvent: (...a: unknown[]) => (logTeamEvent as any)(...a),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  db.teamMember.findFirst.mockResolvedValue({ role: 'OWNER' });
  db.user.findUnique.mockResolvedValue(null);
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-1' });
});

const create = async () => {
  const { TeamInvitationService } =
    await import('@/app/lib/services/team-invitation');
  return TeamInvitationService.createInvitation(
    't1',
    'invitee@example.test',
    'u1'
  );
};
const live = { name: 'Team A', slug: 'a', isActive: true, deletedAt: null };

describe('createInvitation and the state of the team', () => {
  it('asks for isActive and deletedAt of the team', async () => {
    db.team.findUnique.mockResolvedValue(live);
    await create();
    expect(db.team.findUnique.mock.calls[0]?.[0].select).toMatchObject({
      isActive: true,
      deletedAt: true,
    });
  });

  it('a live team: the invitation is created and sent', async () => {
    db.team.findUnique.mockResolvedValue(live);
    expect(await create()).toEqual({ success: true, invitationId: 'inv-1' });
    expect(sendTeamInvitation).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['deleted', { ...live, deletedAt: new Date() }],
    ['stopped', { ...live, isActive: false }],
    [
      'deleted and stopped',
      { ...live, isActive: false, deletedAt: new Date() },
    ],
    ['missing', null],
  ])(
    'a %s team: Team not found, nothing is created or sent',
    async (_n, team) => {
      db.team.findUnique.mockResolvedValue(team);
      expect(await create()).toEqual({
        success: false,
        error: 'Team not found',
      });
      expect(db.teamInvitation.create).not.toHaveBeenCalled();
      expect(sendTeamInvitation).not.toHaveBeenCalled();
      expect(logTeamEvent).not.toHaveBeenCalled();
    }
  );
});

// @vitest-environment node
/**
 * createInvitation: an address that belongs to a current member is refused before anything is written; an account that
 * is not a member goes on; an invitation without options is a MEMBER invitation that expires in 7 days; the mail carries
 * the inviter's name (or "A team member") and the message (PR #396 CRO-1, CRO-2).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn(),
  },
};
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const send = vi.fn();
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation: (...a: unknown[]) => send(...a) },
}));
const audit = vi.fn(async () => undefined);
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logTeamEvent: (...a: unknown[]) => audit(...a) },
}));

const EMAIL = 'invitee@example.test';
const NOW = new Date('2026-12-05T03:00:00Z');
let inviterName: string | null = 'Olive';
let inviteeAccount: { id: string } | null = null;
let inviteeMembership: { id: string } | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('APP_URL', 'http://localhost:33000');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  inviterName = 'Olive';
  inviteeAccount = null;
  inviteeMembership = null;
  db.team.findUnique.mockResolvedValue({
    name: 'Team A',
    slug: 'a',
    isActive: true,
    deletedAt: null,
  });
  // the inviter's membership (OWNER) and the invitee's membership are both read with teamMember.findFirst
  db.teamMember.findFirst.mockImplementation(
    async ({ where }: { where: { userId?: string } }) =>
      where.userId === 'u1' ? { role: 'OWNER' } : inviteeMembership
  );
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id?: string; email?: string } }) =>
      where.id
        ? { name: inviterName, role: 'USER', deletedAt: null }
        : inviteeAccount
  );
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-1' });
  db.teamInvitation.deleteMany.mockResolvedValue({ count: 1 });
  send.mockResolvedValue({ success: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const service = async () =>
  (await import('@/app/lib/services/team-invitation')).TeamInvitationService;

describe('createInvitation: an address that belongs to a current member', () => {
  it('is refused, and nothing is created, sent or audited', async () => {
    inviteeAccount = { id: 'u2' };
    inviteeMembership = { id: 'm2' };
    expect(await (await service()).createInvitation('t1', EMAIL, 'u1')).toEqual(
      {
        success: false,
        error: 'User is already a team member',
      }
    );
    expect(db.teamMember.findFirst).toHaveBeenCalledWith({
      where: { teamId: 't1', userId: 'u2', leftAt: null },
    });
    expect(db.teamInvitation.findFirst).not.toHaveBeenCalled();
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('an account that is not a member of the team goes on to the invitation', async () => {
    inviteeAccount = { id: 'u2' };
    inviteeMembership = null;
    expect(await (await service()).createInvitation('t1', EMAIL, 'u1')).toEqual(
      {
        success: true,
        invitationId: 'inv-1',
      }
    );
    expect(db.teamInvitation.create).toHaveBeenCalledTimes(1);
  });
});

describe('createInvitation: the defaults', () => {
  it('without options the invitation is MEMBER and expires 7 days from now', async () => {
    await (await service()).createInvitation('t1', EMAIL, 'u1');
    const { data } = db.teamInvitation.create.mock.calls[0]![0];
    expect(data.role).toBe('MEMBER');
    expect(data.expiresAt).toEqual(new Date('2026-12-12T03:00:00Z'));
    expect(audit.mock.calls[0]![3]).toMatchObject({ role: 'MEMBER' });
  });

  it('expiresInDays sets the expiry', async () => {
    await (
      await service()
    ).createInvitation('t1', EMAIL, 'u1', {
      expiresInDays: 2,
    });
    expect(db.teamInvitation.create.mock.calls[0]![0].data.expiresAt).toEqual(
      new Date('2026-12-07T03:00:00Z')
    );
  });

  it("the mail carries the inviter's name, the message and the same expiry", async () => {
    await (
      await service()
    ).createInvitation('t1', EMAIL, 'u1', {
      message: 'ようこそ',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: EMAIL,
        teamName: 'Team A',
        inviterName: 'Olive',
        message: 'ようこそ',
        expiresAt: new Date('2026-12-12T03:00:00Z'),
      })
    );
  });

  it('an inviter without a name is "A team member" in the mail', async () => {
    inviterName = null;
    await (await service()).createInvitation('t1', EMAIL, 'u1');
    expect(send.mock.calls[0]![0].inviterName).toBe('A team member');
  });
});

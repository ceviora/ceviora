// @vitest-environment node
/**
 * A person who acts on a team from outside it (a SUPER_ADMIN who is not a member) is named in the audit rows of a new
 * invitation and of the invitation it replaces, with the address of the request; a member is not. A team that is off or
 * deleted is not found when resending; a deleted team is not found when cancelling, but a team that is only off can still have
 * its invitations cancelled; the resend lock is per team.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
const send = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation: send },
}));
const logTeamEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logTeamEvent },
}));

let membership: Record<string, string> = {};
const GLOBAL: Record<string, string> = { root: 'SUPER_ADMIN' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  membership = { owner: 'OWNER' };
  db.team.findUnique.mockResolvedValue({ name: 'Team A', slug: 'a' });
  db.teamMember.findFirst.mockImplementation(
    async ({ where }: { where: { userId: string } }) =>
      membership[where.userId] ? { role: membership[where.userId] } : null
  );
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id?: string } }) =>
      where.id
        ? { name: 'N', role: GLOBAL[where.id] ?? 'USER', deletedAt: null }
        : null
  );
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-new' });
  db.teamInvitation.update.mockResolvedValue({});
  send.mockResolvedValue({ success: true });
});

const service = async () =>
  (await import('@/app/lib/services/team-invitation')).TeamInvitationService;
const invite = async (by: string, ipAddress?: string) =>
  (await service()).createInvitation('team-A', 'bob@example.test', by, {
    role: 'MEMBER',
    ...(ipAddress ? { ipAddress } : {}),
  });

describe('createInvitation: the audit rows', () => {
  it('a SUPER_ADMIN outside the team: actingAs and the address on the INVITATION_SENT row', async () => {
    expect((await invite('root', '203.0.113.7')).success).toBe(true);
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_SENT',
      'root',
      'team-A',
      { invitationId: 'inv-new', role: 'MEMBER', actingAs: 'SUPER_ADMIN' },
      '203.0.113.7'
    );
  });

  it('the replaced invitation row carries the same, and no e-mail address', async () => {
    db.teamInvitation.findFirst.mockResolvedValue({
      id: 'inv-old',
      invitedById: 'gone',
      role: 'MEMBER',
    });
    expect((await invite('root', '203.0.113.7')).success).toBe(true);
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_CANCELLED',
      'root',
      'team-A',
      { invitationId: 'inv-old', replaced: true, actingAs: 'SUPER_ADMIN' },
      '203.0.113.7'
    );
    expect(JSON.stringify(logTeamEvent.mock.calls)).not.toContain(
      'bob@example.test'
    );
  });

  it('a member has no actingAs, and without an address the call keeps its short form', async () => {
    await invite('owner');
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_SENT',
      'owner',
      'team-A',
      { invitationId: 'inv-new', role: 'MEMBER' }
    );
  });
});

describe('a team that is off or deleted', () => {
  const invitationOf = (team: Record<string, unknown>) => ({
    id: 'inv-1',
    teamId: 'team-A',
    email: 'bob@example.test',
    role: 'MEMBER',
    status: 'PENDING',
    team,
  });
  const scope = { teamId: 'team-A', globalRole: 'USER' };
  const OFF = { name: 'Team A', isActive: false, deletedAt: null };
  const DELETED = { name: 'Team A', isActive: true, deletedAt: new Date() };

  it('cancel: a team that is only off still lets the invitation be cancelled (200)', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(invitationOf(OFF));
    expect(
      await (await service()).cancelInvitation('inv-1', 'owner', scope)
    ).toEqual({ success: true });
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
  });

  it('cancel: a deleted team is not found, and nothing changes', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(invitationOf(DELETED));
    expect(
      await (await service()).cancelInvitation('inv-1', 'owner', scope)
    ).toEqual({ success: false, error: 'Invitation not found' });
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it.each([
    ['off', OFF],
    ['deleted', DELETED],
  ])('resend: a team that is %s is not found', async (_n, team) => {
    db.teamInvitation.findUnique.mockResolvedValue(invitationOf(team));
    expect(
      await (await service()).resendInvitation('inv-1', 'owner', scope)
    ).toEqual({ success: false, error: 'Invitation not found' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the resend lock is per team', () => {
  it('a resend that is running for team-A does not make the same id under team-B a "being resent" answer', async () => {
    const live = {
      id: 'inv-1',
      teamId: 'team-A',
      email: 'bob@example.test',
      role: 'MEMBER',
      status: 'PENDING',
      team: { name: 'Team A', isActive: true, deletedAt: null },
    };
    db.teamInvitation.findUnique.mockResolvedValue(live);
    let release: () => void = () => undefined;
    send.mockImplementation(
      () => new Promise(resolve => (release = () => resolve({ success: true })))
    );
    const svc = await service();
    const first = svc.resendInvitation('inv-1', 'owner', {
      teamId: 'team-A',
      globalRole: 'USER',
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const other = await svc.resendInvitation('inv-1', 'owner', {
      teamId: 'team-B',
      globalRole: 'USER',
    });
    expect(other).toEqual({ success: false, error: 'Invitation not found' });
    const same = await svc.resendInvitation('inv-1', 'owner', {
      teamId: 'team-A',
      globalRole: 'USER',
    });
    expect(same.error).toBe('Invitation is already being resent');
    release();
    expect((await first).success).toBe(true);
  });
});

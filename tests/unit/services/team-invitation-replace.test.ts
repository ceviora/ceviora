// @vitest-environment node
/**
 * createInvitation and the rule `mayInvite`: an invitation still pending from someone who can no longer send it is
 * closed (CANCELLED) and the address is invited again (TPA-9); one whose sender still may send it keeps blocking. The
 * rule is the same as the route's and the acceptance's: a SUPER_ADMIN need not be a member, an ADMIN cannot invite an owner.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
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

/** Role of each person in team-A; a missing one is not a member */
let membership: Record<string, string> = {};
let globalRole: Record<string, string> = {};
const deleted = new Set<string>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  membership = { newAdmin: 'ADMIN' };
  globalRole = {};
  deleted.clear();
  db.team.findUnique.mockResolvedValue({ name: 'Team A', slug: 'a' });
  db.teamMember.findFirst.mockImplementation(
    async ({ where }: { where: { userId: string } }) =>
      membership[where.userId] ? { role: membership[where.userId] } : null
  );
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id?: string; email?: string } }) =>
      where.id
        ? {
            name: 'N',
            role: globalRole[where.id] ?? 'USER',
            deletedAt: deleted.has(where.id) ? new Date() : null,
          }
        : null
  );
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-new' });
  db.teamInvitation.update.mockResolvedValue({});
  send.mockResolvedValue({ success: true });
});

const service = async () =>
  (await import('@/app/lib/services/team-invitation')).TeamInvitationService;
const pending = (over: Record<string, unknown> = {}) => ({
  id: 'inv-old',
  teamId: 'team-A',
  email: 'bob@example.test',
  role: 'MEMBER',
  status: 'PENDING',
  invitedById: 'oldAdmin',
  ...over,
});
const invite = async (by: string, role: 'MEMBER' | 'OWNER' = 'MEMBER') =>
  (await service()).createInvitation('team-A', 'bob@example.test', by, {
    role,
  });

describe('createInvitation: a pending invitation of someone who cannot send it any more', () => {
  it('the sender left the team: it is cancelled and the new invitation is created (201 for the route)', async () => {
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    expect(await invite('newAdmin')).toEqual({
      success: true,
      invitationId: 'inv-new',
    });
    expect(db.teamInvitation.update).toHaveBeenCalledWith({
      where: { id: 'inv-old', status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    expect(db.teamInvitation.create).toHaveBeenCalledTimes(1);
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_CANCELLED',
      'newAdmin',
      'team-A',
      { invitationId: 'inv-old', replaced: true }
    );
  });

  it('the sender is only a MEMBER now: cancelled and replaced', async () => {
    membership['oldAdmin'] = 'MEMBER';
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    expect((await invite('newAdmin')).success).toBe(true);
  });

  it('the sender was an ADMIN who invited an OWNER (above their role): cancelled and replaced', async () => {
    membership['oldAdmin'] = 'ADMIN';
    db.teamInvitation.findFirst.mockResolvedValue(pending({ role: 'OWNER' }));
    membership['newAdmin'] = 'OWNER';
    expect((await invite('newAdmin', 'OWNER')).success).toBe(true);
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
  });

  it('the sender still manages the team: the pending invitation stays and blocks', async () => {
    membership['oldAdmin'] = 'ADMIN';
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    expect(await invite('newAdmin')).toEqual({
      success: false,
      error: 'An invitation is already pending for this email',
    });
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
  });

  it('the sender was deleted (still a member row): cancelled and replaced (201)', async () => {
    membership['oldAdmin'] = 'ADMIN';
    deleted.add('oldAdmin');
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    expect((await invite('newAdmin')).success).toBe(true);
    expect(db.teamInvitation.update).toHaveBeenCalledWith({
      where: { id: 'inv-old', status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    expect(db.teamInvitation.create).toHaveBeenCalledTimes(1);
  });

  it('a deleted inviter cannot invite', async () => {
    deleted.add('newAdmin');
    expect(await invite('newAdmin')).toEqual({
      success: false,
      error: 'Insufficient permissions to invite members',
    });
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
  });

  it('a SUPER_ADMIN who is not a member counts as able to send: it stays', async () => {
    globalRole['oldAdmin'] = 'SUPER_ADMIN';
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    expect((await invite('newAdmin')).success).toBe(false);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it('it was accepted meanwhile (the update misses): nothing is created', async () => {
    db.teamInvitation.findFirst.mockResolvedValue(pending());
    db.teamInvitation.update.mockRejectedValue(
      Object.assign(new Error('gone'), { code: 'P2025' })
    );
    expect((await invite('newAdmin')).success).toBe(false);
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
  });
});

describe('createInvitation: the inviter is checked by mayInvite', () => {
  it('a SUPER_ADMIN who is not a member may invite', async () => {
    globalRole['root'] = 'SUPER_ADMIN';
    expect((await invite('root')).success).toBe(true);
  });

  it('an ADMIN cannot invite an OWNER', async () => {
    const res = await invite('newAdmin', 'OWNER');
    expect(res).toEqual({
      success: false,
      error: 'Insufficient permissions to invite members',
    });
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
  });

  it('a MEMBER and an outsider cannot invite', async () => {
    membership['plain'] = 'MEMBER';
    expect((await invite('plain')).success).toBe(false);
    expect((await invite('stranger')).success).toBe(false);
    expect(db.teamInvitation.create).not.toHaveBeenCalled();
  });
});

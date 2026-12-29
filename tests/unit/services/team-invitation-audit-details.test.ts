// @vitest-environment node
/** The audit log of an invitation names the invitation, never the invitee's email (the log outlives the invitation). */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const prismaMock = vi.hoisted(() => ({
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
}));
const logTeamEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/app/lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logTeamEvent },
}));
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation: vi.fn(async () => ({ success: true })) },
}));

let service: typeof import('@/app/lib/services/team-invitation');
beforeAll(async () => {
  vi.resetModules();
  vi.stubEnv('APP_URL', 'http://localhost:33000');
  service = await import('@/app/lib/services/team-invitation');
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const EMAIL = 'invitee@example.test';
const invitation = {
  id: 'inv-1',
  teamId: 'team-A',
  email: EMAIL,
  role: 'MEMBER',
  status: 'PENDING',
  invitedById: 'inviter',
  expiresAt: new Date(Date.now() + 86_400_000),
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.team.findUnique.mockResolvedValue({ name: 'T', slug: 't' });
  prismaMock.teamMember.findFirst.mockResolvedValue({ role: 'OWNER' });
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.teamInvitation.findFirst.mockResolvedValue(null);
  prismaMock.teamInvitation.create.mockResolvedValue(invitation);
  prismaMock.teamInvitation.findUnique.mockResolvedValue(invitation);
  prismaMock.teamInvitation.update.mockResolvedValue(invitation);
});

describe('the audit details of an invitation', () => {
  it('SENT: the invitation id and the role, no email', async () => {
    await service.TeamInvitationService.createInvitation(
      'team-A',
      EMAIL,
      'inviter',
      { role: 'ADMIN' }
    );
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_SENT',
      'inviter',
      'team-A',
      { invitationId: 'inv-1', role: 'ADMIN' }
    );
  });

  it('CANCELLED: the invitation id only', async () => {
    await service.TeamInvitationService.cancelInvitation('inv-1', 'inviter');
    expect(logTeamEvent).toHaveBeenCalledWith(
      'INVITATION_CANCELLED',
      'inviter',
      'team-A',
      { invitationId: 'inv-1' }
    );
  });

  it('no event carries the email, anywhere', async () => {
    await service.TeamInvitationService.createInvitation(
      'team-A',
      EMAIL,
      'inviter'
    );
    await service.TeamInvitationService.cancelInvitation('inv-1', 'inviter');
    expect(JSON.stringify(logTeamEvent.mock.calls)).not.toContain(EMAIL);
  });
});

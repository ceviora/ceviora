// @vitest-environment node
/**
 * resendInvitation: a resent invitation expires 7 days from the resend, in the mail and in the row (PR #396 CRO-5).
 * Creation and resend share `expiryFrom`, so this pins the resend side of that default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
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
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logTeamEvent: vi.fn(async () => undefined) },
}));

const NOW = new Date('2026-12-05T03:00:00Z');
const IN_7_DAYS = new Date('2026-12-12T03:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('APP_URL', 'http://localhost:33000');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  db.teamMember.findFirst.mockResolvedValue({ role: 'OWNER' });
  db.user.findUnique.mockResolvedValue({ name: 'Olive' });
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.findUnique.mockResolvedValue({
    id: 'inv-1',
    teamId: 't1',
    email: 'invitee@example.test',
    role: 'VIEWER',
    status: 'PENDING',
    team: { name: 'Team A' },
  });
  db.teamInvitation.update.mockResolvedValue({});
  send.mockResolvedValue({ success: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('resendInvitation: the expiry', () => {
  it('the mail and the updated row both expire 7 days from the resend', async () => {
    const { TeamInvitationService } =
      await import('@/app/lib/services/team-invitation');
    expect(await TeamInvitationService.resendInvitation('inv-1', 'u1')).toEqual(
      { success: true }
    );
    expect(send.mock.calls[0]![0].expiresAt).toEqual(IN_7_DAYS);
    expect(db.teamInvitation.update.mock.calls[0]![0].data.expiresAt).toEqual(
      IN_7_DAYS
    );
  });
});

/** An invitation is created / resent only when the link has an origin that is certainly one */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  team: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  teamInvitation: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    findUnique: vi.fn(),
  },
};
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
const logError = vi.fn();
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: (...a: unknown[]) => logError(...a),
  },
}));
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

const NOT_CONFIGURED = {
  success: false,
  error: 'Invitation e-mail is not configured',
};
const env = (pub: string, app: string) => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', pub);
  vi.stubEnv('APP_URL', app);
};

beforeEach(() => {
  vi.clearAllMocks();
  db.team.findUnique.mockResolvedValue({ name: 'Team A', slug: 'a' });
  db.teamMember.findFirst.mockResolvedValue({ role: 'OWNER' });
  db.user.findUnique.mockResolvedValue(null);
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-1' });
  db.teamInvitation.update.mockResolvedValue({});
  db.teamInvitation.findUnique.mockResolvedValue({
    id: 'inv-1',
    teamId: 't1',
    email: 'invitee@example.test',
    status: 'PENDING',
    team: { name: 'Team A' },
  });
});
afterEach(() => vi.unstubAllEnvs());

const create = async () => {
  const { TeamInvitationService } =
    await import('@/app/lib/services/team-invitation');
  return TeamInvitationService.createInvitation(
    't1',
    'invitee@example.test',
    'u1'
  );
};
const resend = async () => {
  const { TeamInvitationService } =
    await import('@/app/lib/services/team-invitation');
  return TeamInvitationService.resendInvitation('inv-1', 'u1');
};
const nothingHappened = () => {
  expect(db.teamInvitation.create).not.toHaveBeenCalled();
  expect(db.teamInvitation.update).not.toHaveBeenCalled();
  expect(sendTeamInvitation).not.toHaveBeenCalled();
  expect(logTeamEvent).not.toHaveBeenCalled();
};

describe('createInvitation', () => {
  it('both variables unset: nothing is created or sent, and the names (not values) are logged', async () => {
    env('', '');
    expect(await create()).toEqual(NOT_CONFIGURED);
    nothingHappened();
    const text = String(logError.mock.calls[0]?.[0]);
    expect(text).toContain('NEXT_PUBLIC_APP_URL');
    expect(text).toContain('APP_URL');
  });

  it.each([
    'localhost:33000',
    'javascript:alert(1)',
    'https://user:pw@app.example.test',
    'https://app.example.test?x=1',
  ])('a bad value (%s) stops it, and the value is not logged', async value => {
    env(value, '');
    expect(await create()).toEqual(NOT_CONFIGURED);
    nothingHappened();
    expect(JSON.stringify(logError.mock.calls)).not.toContain(value);
  });

  it('NEXT_PUBLIC_APP_URL wins over APP_URL, and the trailing slash is dropped', async () => {
    env('https://a.example.test/', 'https://b.example.test');
    expect((await create()).success).toBe(true);
    const mail = (
      sendTeamInvitation.mock.calls[0] as unknown as [{ invitationUrl: string }]
    )[0];
    expect(
      mail.invitationUrl.startsWith(
        'https://a.example.test/teams/accept-invitation?token='
      )
    ).toBe(true);
    expect(logTeamEvent).toHaveBeenCalledTimes(1);
  });

  it('APP_URL alone is used', async () => {
    env('', 'https://b.example.test');
    await create();
    const mail = (
      sendTeamInvitation.mock.calls[0] as unknown as [{ invitationUrl: string }]
    )[0];
    expect(mail.invitationUrl.startsWith('https://b.example.test/')).toBe(true);
  });
});

describe('resendInvitation', () => {
  it('unset: the token is not replaced, nothing is sent', async () => {
    env('', '');
    expect(await resend()).toEqual(NOT_CONFIGURED);
    nothingHappened();
  });

  it('a bad value stops it before the token is replaced', async () => {
    env('javascript:alert(1)', '');
    expect(await resend()).toEqual(NOT_CONFIGURED);
    nothingHappened();
  });

  it('a good origin replaces the token and sends the link', async () => {
    env('https://a.example.test', '');
    expect(await resend()).toEqual({ success: true });
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
    const mail = (
      sendTeamInvitation.mock.calls[0] as unknown as [{ invitationUrl: string }]
    )[0];
    expect(
      mail.invitationUrl.startsWith(
        'https://a.example.test/teams/accept-invitation?token='
      )
    ).toBe(true);
  });
});

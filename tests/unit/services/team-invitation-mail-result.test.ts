// @vitest-environment node
/**
 * The result of the invitation mail decides the invitation: only `{ success: true }` is a sent mail; a failure removes
 * the row that was just created (and writes no audit row); an address with no account is a refusal of its own; a
 * resend changes the row only after the mail went out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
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
const send = vi.fn();
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation: (...a: unknown[]) => send(...a) },
}));
const audit = vi.fn(async () => undefined);
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logTeamEvent: (...a: unknown[]) => audit(...a) },
}));

const EMAIL = 'invitee@example.test';
const FAILED = { success: false, error: 'Invitation e-mail could not be sent' };

const fkError = (over: Record<string, unknown>) =>
  Object.assign(new Error('foreign key'), { code: 'P2003', meta: over });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'http://localhost:33000');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
  db.team.findUnique.mockResolvedValue({ name: 'Team A', slug: 'a' });
  db.teamMember.findFirst.mockResolvedValue({ role: 'OWNER' });
  // the invitee has no account yet (looked up by email); the inviter is read by id
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id?: string; email?: string } }) =>
      where.id ? { name: 'Olive' } : null
  );
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.create.mockResolvedValue({ id: 'inv-1' });
  db.teamInvitation.update.mockResolvedValue({});
  db.teamInvitation.deleteMany.mockResolvedValue({ count: 1 });
  db.teamInvitation.findUnique.mockResolvedValue({
    id: 'inv-1',
    teamId: 't1',
    email: EMAIL,
    role: 'VIEWER',
    status: 'PENDING',
    team: { name: 'Team A' },
  });
  send.mockResolvedValue({ success: true });
});
afterEach(() => vi.unstubAllEnvs());

const service = async () =>
  (await import('@/app/lib/services/team-invitation')).TeamInvitationService;
const create = async () =>
  (await service()).createInvitation('t1', EMAIL, 'u1', { role: 'ADMIN' });
const resend = async () => (await service()).resendInvitation('inv-1', 'u1');

describe('createInvitation: the mail result', () => {
  it.each([
    ['{ success: false }', async () => ({ success: false })],
    ['undefined', async () => undefined],
    [
      'an exception',
      async () => {
        throw new Error(`smtp down for ${EMAIL}`);
      },
    ],
  ])(
    '%s is a failure: the row is removed, nothing is audited',
    async (_n, impl) => {
      send.mockImplementation(impl);
      expect(await create()).toEqual(FAILED);
      expect(db.teamInvitation.deleteMany).toHaveBeenCalledWith({
        where: { id: 'inv-1', status: 'PENDING' },
      });
      expect(audit).not.toHaveBeenCalled();
    }
  );

  it('logs ids and the error code, never the address, the token or the error message', async () => {
    send.mockRejectedValue(
      Object.assign(new Error(`smtp down for ${EMAIL}`), { code: 'ESOCKET' })
    );
    await create();
    const logged = JSON.stringify(logError.mock.calls);
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain('smtp down');
    const token = new URL(
      (send.mock.calls[0]![0] as { invitationUrl: string }).invitationUrl
    ).searchParams.get('token')!;
    expect(logged).not.toContain(token);
    expect(logged).toContain('inv-1');
    expect(logged).toContain('ESOCKET');
  });

  it('a failure to remove the row is logged (ids only) and the result is the same failure', async () => {
    send.mockResolvedValue({ success: false });
    db.teamInvitation.deleteMany.mockRejectedValue(
      Object.assign(new Error(`cannot delete ${EMAIL}`), { code: 'P1001' })
    );
    expect(await create()).toEqual(FAILED);
    const logged = JSON.stringify(logError.mock.calls);
    expect(logged).toContain('inv-1');
    expect(logged).not.toContain(EMAIL);
    expect(audit).not.toHaveBeenCalled();
  });

  it('a sent mail is audited once (invitation id and role, no email) and the row stays', async () => {
    expect(await create()).toEqual({ success: true, invitationId: 'inv-1' });
    expect(db.teamInvitation.deleteMany).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith('INVITATION_SENT', 'u1', 't1', {
      invitationId: 'inv-1',
      role: 'ADMIN',
    });
  });

  it('reads the inviter before the row is created (nothing sits between the create and the send)', async () => {
    const order: string[] = [];
    db.user.findUnique.mockImplementation(
      async ({ where }: { where: { id?: string } }) => {
        if (!where.id) return null;
        order.push('inviter');
        return { name: 'Olive' };
      }
    );
    db.teamInvitation.create.mockImplementation(async () => {
      order.push('create');
      return { id: 'inv-1' };
    });
    send.mockImplementation(async () => {
      order.push('send');
      return { success: true };
    });
    await create();
    expect(order).toEqual(['inviter', 'create', 'send']);
  });
});

describe('createInvitation: an address with no account', () => {
  it.each([
    [
      'the pg adapter constraint',
      {
        driverAdapterError: {
          cause: { constraint: { index: 'team_invitations_email_fkey' } },
        },
      },
    ],
    ['the column name', { field_name: 'team_invitations_email_fkey (index)' }],
  ])(
    'a foreign key violation on the email (%s) is a refusal of its own',
    async (_n, meta) => {
      db.teamInvitation.create.mockRejectedValue(fkError(meta));
      expect(await create()).toEqual({
        success: false,
        error: 'No account exists for this email address',
      });
      expect(send).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'a P2003 on another key',
      fkError({ field_name: 'team_invitations_teamId_fkey' }),
    ],
    ['a P2003 with no detail', fkError({})],
    ['another error', Object.assign(new Error('boom'), { code: 'P2002' })],
    ['a plain error', new Error('boom')],
  ])('%s is a failure to create', async (_n, error) => {
    db.teamInvitation.create.mockRejectedValue(error);
    expect(await create()).toEqual({
      success: false,
      error: 'Failed to create invitation',
    });
    expect(send).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('resendInvitation', () => {
  it('a failed mail changes nothing in the database and audits nothing', async () => {
    send.mockResolvedValue({ success: false });
    expect(await resend()).toEqual(FAILED);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('an exception is a failure too', async () => {
    send.mockRejectedValue(new Error('smtp down'));
    expect(await resend()).toEqual(FAILED);
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });

  it('a sent mail is followed by one update (token and expiry), and audited with resent: true and no email', async () => {
    const order: string[] = [];
    send.mockImplementation(async () => {
      order.push('send');
      return { success: true };
    });
    db.teamInvitation.update.mockImplementation(async () => {
      order.push('update');
      return {};
    });
    expect(await resend()).toEqual({ success: true });
    expect(order).toEqual(['send', 'update']);
    expect(db.teamInvitation.update).toHaveBeenCalledTimes(1);
    const arg = db.teamInvitation.update.mock.calls[0]![0];
    expect(arg.where).toEqual({ id: 'inv-1', status: 'PENDING' });
    const data = arg.data;
    expect(data.token).toMatch(/^sha256:/);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith('INVITATION_SENT', 'u1', 't1', {
      invitationId: 'inv-1',
      role: 'VIEWER',
      resent: true,
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(EMAIL);
  });

  it('an update that fails after the mail is a failure and is not audited', async () => {
    db.teamInvitation.update.mockRejectedValue(new Error('db down'));
    expect(await resend()).toEqual({
      success: false,
      error: 'Failed to resend invitation',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('an invitation closed while the mail was sent gets no new token and no audit row', async () => {
    send.mockImplementation(async () => {
      // cancelInvitation / declineInvitation ran during the SMTP wait: the guarded update matches no row
      db.teamInvitation.update.mockRejectedValue(
        Object.assign(new Error('not found'), { code: 'P2025' })
      );
      return { success: true };
    });
    expect(await resend()).toEqual({
      success: false,
      error: 'Invitation is no longer pending',
    });
    expect(audit).not.toHaveBeenCalled();
  });
});

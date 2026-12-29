// @vitest-environment node
/**
 * An invitation whose mail was not sent leaves nothing behind, against a real PostgreSQL: an address with no account is
 * refused before any mail; a failed mail removes the row (and the next invitation to the same address works); a failed
 * resend leaves the token hash and the expiry as they were.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-invitation-mail-failure.db.test.ts
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('invitation mail failure against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let ownerId: string;
  let inviteeEmail: string;
  const stamp = `${Date.now()}`;
  const sent: string[] = [];
  let spy: ReturnType<typeof vi.spyOn>;
  let service: typeof import('@/app/lib/services/team-invitation').TeamInvitationService;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.stubEnv('APP_URL', 'http://localhost:33000');
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const mk = (name: string) =>
      db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
    const owner = await mk('mf-owner');
    ownerId = owner.id;
    inviteeEmail = (await mk('mf-invitee')).email;
    const team = await db.team.create({
      data: { name: `mf-${stamp}`, slug: `mf-${stamp}` },
    });
    teamId = team.id;
    await db.teamMember.create({
      data: { userId: ownerId, teamId, role: 'OWNER' },
    });
    const { EmailService } = await import('@/app/lib/services/email');
    spy = vi.spyOn(EmailService, 'sendTeamInvitation');
    service = (await import('@/app/lib/services/team-invitation'))
      .TeamInvitationService;
  });

  afterEach(() => {
    sent.length = 0;
    spy.mockReset();
  });

  afterAll(async () => {
    if (!db) return;
    vi.unstubAllEnvs();
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: {
        email: { in: [inviteeEmail, `mf-owner-${stamp}@example.test`] },
      },
    });
    await db.$disconnect();
  });

  const rows = () => db.teamInvitation.count({ where: { teamId } });
  const ok = () =>
    spy.mockImplementation(async (o: { invitationUrl: string }) => {
      sent.push(o.invitationUrl);
      return { success: true };
    });

  it('an address with no account is refused: no row, no mail', async () => {
    ok();
    const result = await service.createInvitation(
      teamId,
      `nobody-${stamp}@example.test`,
      ownerId
    );
    expect(result).toEqual({
      success: false,
      error: 'No account exists for this email address',
    });
    expect(await rows()).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a failed mail leaves no row, and the next invitation to the same address succeeds', async () => {
    spy.mockResolvedValue({ success: false });
    const failed = await service.createInvitation(
      teamId,
      inviteeEmail,
      ownerId
    );
    expect(failed).toEqual({
      success: false,
      error: 'Invitation e-mail could not be sent',
    });
    expect(await rows()).toBe(0);

    ok();
    const again = await service.createInvitation(teamId, inviteeEmail, ownerId);
    expect(again.success).toBe(true);
    expect(await rows()).toBe(1);
  });

  it('a failed resend leaves the token hash and the expiry as they were', async () => {
    const invitation = await db.teamInvitation.findFirstOrThrow({
      where: { teamId },
    });
    spy.mockRejectedValue(new Error('smtp down'));
    const result = await service.resendInvitation(invitation.id, ownerId);
    expect(result).toEqual({
      success: false,
      error: 'Invitation e-mail could not be sent',
    });
    const after = await db.teamInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    });
    expect(after.token).toBe(invitation.token);
    expect(after.expiresAt.getTime()).toBe(invitation.expiresAt.getTime());
  });
});

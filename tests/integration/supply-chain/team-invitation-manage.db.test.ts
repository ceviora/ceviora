// @vitest-environment node
/**
 * Cancelling and resending a team invitation, and inviting again, against a real PostgreSQL:
 *  - an invitation resent by another ADMIN becomes theirs (`invitedById`), so it still accepts after the first sender left;
 *  - an ADMIN cannot resend or cancel an invitation to the OWNER role (and nothing changes);
 *  - a pending invitation whose sender left is closed when the address is invited again (201 for the route);
 *  - the routes: cancel is a 200 once and a 409 after, and a cancelled invitation does not accept.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-invitation-manage.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { newInvitationToken } from '@/app/lib/teams/invitation-digest';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('invitation cancel / resend against PostgreSQL', () => {
  let db: PrismaClient;
  let accept: { POST: Handler };
  let members: { POST: Handler };
  let cancelRoute: { DELETE: Handler };
  let resendRoute: { POST: Handler };
  let service: typeof import('@/app/lib/services/team-invitation');

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string; email: string }> = {};
  const caller = callerFor(users, { clientIp: '198.51.100.99' });
  let teamId: string;
  let otherTeamId: string;

  const mkUser = async (name: string) => {
    const email = `${name}-${stamp}@example.test`;
    const user = await db.user.create({
      data: {
        email,
        passwordHash: 'x',
        name,
        role: 'USER',
        emailVerified: true,
        lastLoginAt: new Date(),
      },
    });
    users[name] = {
      id: user.id,
      email,
      jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
    };
  };
  const join = (
    name: string,
    role: 'OWNER' | 'ADMIN' | 'MEMBER',
    team = teamId
  ) =>
    db.teamMember.create({
      data: { teamId: team, userId: users[name]!.id, role },
    });

  const invite = async (
    invitee: string,
    by: string,
    role: 'OWNER' | 'ADMIN' | 'MEMBER' = 'MEMBER',
    team = teamId
  ) => {
    const { token, stored } = newInvitationToken();
    const row = await db.teamInvitation.create({
      data: {
        teamId: team,
        email: users[invitee]!.email,
        role,
        token: stored,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 86_400_000),
        invitedById: users[by]!.id,
      },
    });
    return { token, id: row.id };
  };
  const row = (id: string) =>
    db.teamInvitation.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    vi.stubEnv('APP_URL', 'http://localhost:33000');
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    for (const name of [
      'owner',
      'adminA',
      'adminB',
      'member',
      'outsider',
      'gone',
      'i1',
      'i2',
      'i3',
      'i4',
      'i5',
      'i6',
    ])
      await mkUser(name);
    const team = await db.team.create({
      data: { name: `inv-manage-${stamp}`, slug: `inv-manage-${stamp}` },
    });
    teamId = team.id;
    const other = await db.team.create({
      data: { name: `inv-manage-o-${stamp}`, slug: `inv-manage-o-${stamp}` },
    });
    otherTeamId = other.id;
    await join('owner', 'OWNER');
    await join('adminA', 'ADMIN');
    await join('adminB', 'ADMIN');
    await join('member', 'MEMBER');
    await join('outsider', 'OWNER', otherTeamId);
    accept = await import('@/app/api/teams/invitations/accept/route');
    members = await import('@/app/api/teams/[teamId]/members/route');
    cancelRoute =
      (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/route')) as unknown as {
        DELETE: Handler;
      };
    resendRoute =
      (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/resend/route')) as unknown as {
        POST: Handler;
      };
    service = await import('@/app/lib/services/team-invitation');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.team.deleteMany({ where: { name: { endsWith: `-${stamp}` } } });
    await db.auditLog.deleteMany({
      where: { userId: { in: Object.values(users).map(u => u.id) } },
    });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  /** The audit row of an action of `root` (a SUPER_ADMIN outside the team): who, which team, actingAs, no address */
  const expectAudit = async (
    action: string,
    details: Record<string, unknown>
  ) => {
    let found: Awaited<ReturnType<typeof db.auditLog.findMany>> = [];
    await vi.waitFor(async () => {
      found = await db.auditLog.findMany({
        where: { action, userId: users['root']!.id, resourceId: teamId },
      });
      expect(found.length).toBeGreaterThan(0);
    });
    const last = found[found.length - 1]!;
    expect(last.resource).toBe('team');
    expect(last.details).toMatchObject({ actingAs: 'SUPER_ADMIN', ...details });
    expect(last.ipAddress).toBeTruthy();
    expect(JSON.stringify(found)).not.toContain('@example.test');
  };

  const withMail = async <T>(fn: (sent: string[]) => Promise<T>) => {
    const { EmailService } = await import('@/app/lib/services/email');
    const sent: string[] = [];
    const spy = vi
      .spyOn(EmailService, 'sendTeamInvitation')
      .mockImplementation(async (input: { invitationUrl: string }) => {
        sent.push(new URL(input.invitationUrl).searchParams.get('token')!);
        return { success: true };
      });
    try {
      return await fn(sent);
    } finally {
      spy.mockRestore();
    }
  };

  it('the first sender left, another ADMIN resends: it becomes theirs and the new link accepts (200)', async () => {
    const first = await join('gone', 'ADMIN');
    const { id } = await invite('i1', 'gone');
    await db.teamMember.update({
      where: { id: first.id },
      data: { leftAt: new Date() },
    });
    await withMail(async sent => {
      const result = await service.TeamInvitationService.resendInvitation(
        id,
        users['adminB']!.id
      );
      expect(result).toEqual({ success: true });
      expect((await row(id)).invitedById).toBe(users['adminB']!.id);
      const res = await caller(
        accept.POST,
        'POST',
        '/api/teams/invitations/accept',
        {
          as: 'i1',
          body: { token: sent[0] },
        }
      );
      expect(res.status).toBe(200);
    });
  });

  it('an ADMIN cannot resend an invitation to the OWNER role: refused, no mail, the row is as it was', async () => {
    const { id } = await invite('i2', 'owner', 'OWNER');
    const before = await row(id);
    await withMail(async sent => {
      const result = await service.TeamInvitationService.resendInvitation(
        id,
        users['adminA']!.id,
        { teamId, globalRole: 'USER' }
      );
      expect(result).toEqual({
        success: false,
        error: 'Insufficient permissions',
      });
      expect(sent).toHaveLength(0);
    });
    const after = await row(id);
    expect(after.token).toBe(before.token);
    expect(after.invitedById).toBe(before.invitedById);
    // the OWNER may
    await withMail(async () => {
      expect(
        (
          await service.TeamInvitationService.resendInvitation(
            id,
            users['owner']!.id,
            { teamId, globalRole: 'USER' }
          )
        ).success
      ).toBe(true);
    });
  });

  it('cancel by the route: 200, then 409; the cancelled invitation does not accept; another team and a member are refused', async () => {
    const { id, token } = await invite('i3', 'owner');
    const as = (name: string) =>
      caller(
        cancelRoute.DELETE,
        'DELETE',
        `/api/teams/${teamId}/invitations/${id}`,
        {
          as: name,
          params: { teamId, invitationId: id },
        }
      );
    expect((await as('member')).status).toBe(403);
    expect((await row(id)).status).toBe('PENDING');
    expect((await as('adminA')).status).toBe(200);
    expect((await row(id)).status).toBe('CANCELLED');
    expect((await as('adminA')).status).toBe(409);
    const res = await caller(
      accept.POST,
      'POST',
      '/api/teams/invitations/accept',
      {
        as: 'i3',
        body: { token },
      }
    );
    expect(res.status).toBe(404);
  });

  it("the owner of another team cannot reach this team's invitation through their own team's path (404)", async () => {
    const { id } = await invite('i4', 'owner');
    const res = await caller(
      cancelRoute.DELETE,
      'DELETE',
      `/api/teams/${otherTeamId}/invitations/${id}`,
      {
        as: 'outsider',
        params: { teamId: otherTeamId, invitationId: id },
      }
    );
    expect(res.status).toBe(404);
    expect((await row(id)).status).toBe('PENDING');
  });

  it('resend by the route: 200 for an ADMIN, the invitation is theirs; 403 for an ADMIN on an OWNER invitation', async () => {
    const mine = await invite('i5', 'owner');
    const ownerInv = await invite('i6', 'owner', 'OWNER');
    await withMail(async () => {
      const ok = await caller(
        resendRoute.POST,
        'POST',
        `/api/teams/${teamId}/invitations/${mine.id}/resend`,
        { as: 'adminA', params: { teamId, invitationId: mine.id } }
      );
      expect(ok.status).toBe(200);
      expect((await row(mine.id)).invitedById).toBe(users['adminA']!.id);
      const refused = await caller(
        resendRoute.POST,
        'POST',
        `/api/teams/${teamId}/invitations/${ownerInv.id}/resend`,
        { as: 'adminA', params: { teamId, invitationId: ownerInv.id } }
      );
      expect(refused.status).toBe(403);
    });
  });

  it('a SUPER_ADMIN who is not a member resends: the invitation becomes theirs and the new link accepts (200)', async () => {
    await mkUser('root');
    await db.user.update({
      where: { id: users['root']!.id },
      data: { role: 'SUPER_ADMIN' },
    });
    users['root']!.jwt = signAccessToken({
      sub: users['root']!.id,
      email: users['root']!.email,
      role: 'SUPER_ADMIN',
    });
    await mkUser('rinvitee');
    const { id } = await invite('rinvitee', 'owner');
    await withMail(async sent => {
      const res = await caller(
        resendRoute.POST,
        'POST',
        `/api/teams/${teamId}/invitations/${id}/resend`,
        { as: 'root', params: { teamId, invitationId: id } }
      );
      expect(res.status).toBe(200);
      expect((await row(id)).invitedById).toBe(users['root']!.id);
      await expectAudit('INVITATION_SENT', { resent: true });
      const accepted = await caller(
        accept.POST,
        'POST',
        '/api/teams/invitations/accept',
        { as: 'rinvitee', body: { token: sent[0] } }
      );
      expect(accepted.status).toBe(200);
    });
  });

  it('a SUPER_ADMIN who is not a member cancels: 200, and the audit row says who, where and that they acted from outside', async () => {
    await mkUser('cinvitee');
    const { id } = await invite('cinvitee', 'owner');
    const res = await caller(
      cancelRoute.DELETE,
      'DELETE',
      `/api/teams/${teamId}/invitations/${id}`,
      { as: 'root', params: { teamId, invitationId: id } }
    );
    expect(res.status).toBe(200);
    expect((await row(id)).status).toBe('CANCELLED');
    await expectAudit('INVITATION_CANCELLED', { invitationId: id });
  });

  it('after a resend through the route the old token is a 404 and the new one accepts (200)', async () => {
    await mkUser('tinvitee');
    const { id, token } = await invite('tinvitee', 'owner');
    await withMail(async sent => {
      const res = await caller(
        resendRoute.POST,
        'POST',
        `/api/teams/${teamId}/invitations/${id}/resend`,
        { as: 'adminA', params: { teamId, invitationId: id } }
      );
      expect(res.status).toBe(200);
      expect(sent[0]).not.toBe(token);
      const old = await caller(
        accept.POST,
        'POST',
        '/api/teams/invitations/accept',
        { as: 'tinvitee', body: { token } }
      );
      expect(old.status).toBe(404);
      const fresh = await caller(
        accept.POST,
        'POST',
        '/api/teams/invitations/accept',
        { as: 'tinvitee', body: { token: sent[0] } }
      );
      expect(fresh.status).toBe(200);
    });
  });

  it('a second resend within five minutes is a 429 with Retry-After, and a deleted sender does not block a new invitation (201)', async () => {
    await mkUser('rrinvitee');
    const { id } = await invite('rrinvitee', 'owner');
    await withMail(async () => {
      const path = `/api/teams/${teamId}/invitations/${id}/resend`;
      const as = () =>
        caller(resendRoute.POST, 'POST', path, {
          as: 'adminA',
          params: { teamId, invitationId: id },
        });
      expect((await as()).status).toBe(200);
      // the first resend of a fresh row is free; the update moved updatedAt well after createdAt only if time passed:
      // age the creation, then the second resend sees a resend a moment ago
      await db.$executeRaw`UPDATE team_invitations SET "createdAt" = "createdAt" - interval '1 hour' WHERE id = ${id}`;
      const second = await as();
      expect(second.status).toBe(429);
      expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
    });
    await mkUser('sender3');
    const sender = await join('sender3', 'ADMIN');
    await mkUser('dinvitee');
    const old = await invite('dinvitee', 'sender3');
    await db.user.update({
      where: { id: users['sender3']!.id },
      data: { deletedAt: new Date() },
    });
    expect(sender.leftAt).toBeNull(); // still a member row: only the deletion makes the invitation dead
    await withMail(async () => {
      const res = await caller(
        members.POST,
        'POST',
        `/api/teams/${teamId}/members`,
        {
          as: 'adminA',
          params: { teamId },
          body: { email: users['dinvitee']!.email, role: 'MEMBER' },
        }
      );
      expect(res.status).toBe(201);
      expect((await row(old.id)).status).toBe('CANCELLED');
    });
  });

  it('a new invitation by a SUPER_ADMIN outside the team: the INVITATION_SENT row keeps the address and actingAs', async () => {
    await mkUser('ninvitee');
    await withMail(async () => {
      const res = await caller(
        members.POST,
        'POST',
        `/api/teams/${teamId}/members`,
        {
          as: 'root',
          params: { teamId },
          body: { email: users['ninvitee']!.email, role: 'MEMBER' },
        }
      );
      expect(res.status).toBe(201);
    });
    await expectAudit('INVITATION_SENT', { role: 'MEMBER' });
  });

  it('inviting again after the sender left: the old invitation is CANCELLED and the new one is created (201)', async () => {
    const name = 'gone2';
    await mkUser(name);
    await mkUser('sender2');
    const first = await join('sender2', 'ADMIN');
    const old = await invite(name, 'sender2');
    await db.teamMember.update({
      where: { id: first.id },
      data: { leftAt: new Date() },
    });
    await withMail(async () => {
      const res = await caller(
        members.POST,
        'POST',
        `/api/teams/${teamId}/members`,
        {
          as: 'adminA',
          params: { teamId },
          body: { email: users[name]!.email, role: 'MEMBER' },
        }
      );
      expect(res.status).toBe(201);
      expect((await row(old.id)).status).toBe('CANCELLED');
      expect(
        await db.teamInvitation.count({
          where: { teamId, email: users[name]!.email, status: 'PENDING' },
        })
      ).toBe(1);
    });
  });

  it('inviting again while the sender still manages the team: 400, the old one stays', async () => {
    const { id } = await invite('i4', 'owner');
    await db.teamInvitation.updateMany({
      where: { email: users['i4']!.email, id: { not: id } },
      data: { status: 'CANCELLED' },
    });
    const res = await caller(
      members.POST,
      'POST',
      `/api/teams/${teamId}/members`,
      {
        as: 'adminA',
        params: { teamId },
        body: { email: users['i4']!.email, role: 'MEMBER' },
      }
    );
    expect(res.status).toBe(400);
    expect((await row(id)).status).toBe('PENDING');
  });
});

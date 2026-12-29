// @vitest-environment node
/**
 * The audit row of a new invitation against a real PostgreSQL (PR #390 CRO-12): the invitation id of the 201 answer is
 * the one in the INVITATION_SENT row; the row has no `resent` (it is a new invitation, not a resend), the address is
 * the one the request was sent from, and `actingAs` names a SUPER_ADMIN who acts from outside the team.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-invitation-create-audit.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const SENDER_IP = '198.51.100.77';

describe.skipIf(!url)('a new invitation: the audit row', () => {
  let db: PrismaClient;
  let members: { POST: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string; email: string }> = {};
  const caller = callerFor(users, { clientIp: SENDER_IP });
  let teamId: string;

  const mkUser = async (
    name: string,
    role: 'USER' | 'SUPER_ADMIN' = 'USER'
  ) => {
    const email = `${name}-${stamp}@example.test`;
    const user = await db.user.create({
      data: {
        email,
        passwordHash: 'x',
        name,
        role,
        emailVerified: true,
        lastLoginAt: new Date(),
      },
    });
    users[name] = {
      id: user.id,
      email,
      jwt: signAccessToken({ sub: user.id, email, role }),
    };
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    vi.stubEnv('APP_URL', 'http://localhost:33000');
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    await mkUser('root', 'SUPER_ADMIN');
    await mkUser('invitee');
    const team = await db.team.create({
      data: { name: `inv-audit-${stamp}`, slug: `inv-audit-${stamp}` },
    });
    teamId = team.id;
    members = await import('@/app/api/teams/[teamId]/members/route');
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

  it('the INVITATION_SENT row of the invitation id of the 201: no resent, the sender address, actingAs', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    const spy = vi
      .spyOn(EmailService, 'sendTeamInvitation')
      .mockResolvedValue({ success: true });
    let invitationId: string;
    try {
      const res = await caller(
        members.POST,
        'POST',
        `/api/teams/${teamId}/members`,
        {
          as: 'root',
          params: { teamId },
          body: { email: users['invitee']!.email, role: 'MEMBER' },
        }
      );
      expect(res.status).toBe(201);
      invitationId = res.body.invitationId;
      expect(typeof invitationId).toBe('string');
    } finally {
      spy.mockRestore();
    }
    let rows: Awaited<ReturnType<typeof db.auditLog.findMany>> = [];
    await vi.waitFor(async () => {
      rows = (
        await db.auditLog.findMany({
          where: {
            action: 'INVITATION_SENT',
            userId: users['root']!.id,
            resourceId: teamId,
          },
        })
      ).filter(
        r =>
          (r.details as { invitationId?: string } | null)?.invitationId ===
          invitationId
      );
      expect(rows).toHaveLength(1);
    });
    const row = rows[0]!;
    expect(row.details).not.toHaveProperty('resent');
    expect(row.details).toMatchObject({
      invitationId,
      role: 'MEMBER',
      actingAs: 'SUPER_ADMIN',
    });
    expect(row.ipAddress).toBe(SENDER_IP);
  });
});

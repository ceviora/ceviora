// @vitest-environment node
/**
 * The team API against a real PostgreSQL: what each team role reads (the bearer token of an invitation is never in an
 * answer; invitations only for OWNER / ADMIN; no lastLoginAt; GET /api/teams has no other member's email), and the
 * last-owner rule under concurrency (two owners that leave or demote each other at once leave one owner, not none).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-invitation-exposure.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { TEAM_MEMBERS_LOCK_NAMESPACE } from '@/app/lib/teams/member-change';
import {
  hashInvitationToken,
  hashStoredInvitationTokens,
} from '@/app/lib/teams/invitation-digest';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)(
  'team API exposure and last-owner rule against PostgreSQL',
  () => {
    let db: PrismaClient;
    let teamRoute: { GET: Handler };
    let teamsRoute: { GET: Handler };
    let membersRoute: { GET: Handler };
    let memberRoute: { PATCH: Handler; DELETE: Handler };

    const stamp = `${Date.now()}`;
    const users: Record<string, { id: string; jwt: string }> = {};
    const memberIds: Record<string, string> = {};
    let teamId: string;
    const caller = callerFor(users, { clientIp: '198.51.100.77' });
    const SECRET_TOKEN = `secret-token-${stamp}`;

    const makeTeam = async (name: string, roles: Record<string, string>) => {
      const team = await db.team.create({
        data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
      });
      for (const [who, role] of Object.entries(roles)) {
        const m = await db.teamMember.create({
          data: {
            userId: users[who]!.id,
            teamId: team.id,
            role: role as 'OWNER',
          },
        });
        memberIds[`${name}:${who}`] = m.id;
      }
      return team.id;
    };

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      delete process.env['UNIFIED_RATE_LIMITING'];
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 10 });

      for (const name of [
        'owner',
        'owner2',
        'admin',
        'member',
        'viewer',
        'outsider',
        'invitee',
      ]) {
        const user = await db.user.create({
          data: {
            email: `${name}-${stamp}@example.test`,
            passwordHash: 'x',
            name,
            role: 'USER',
            lastLoginAt: new Date(),
          },
        });
        users[name] = {
          id: user.id,
          jwt: signAccessToken({
            sub: user.id,
            email: user.email,
            role: 'USER',
          }),
        };
      }

      teamId = await makeTeam('main', {
        owner: 'OWNER',
        admin: 'ADMIN',
        member: 'MEMBER',
        viewer: 'VIEWER',
      });
      await db.teamInvitation.create({
        data: {
          teamId,
          email: `invitee-${stamp}@example.test`, // FK to User.email
          token: SECRET_TOKEN,
          expiresAt: new Date(Date.now() + 86_400_000),
          invitedById: users['owner']!.id,
        },
      });

      teamRoute = await import('@/app/api/teams/[teamId]/route');
      teamsRoute = await import('@/app/api/teams/route');
      membersRoute = await import('@/app/api/teams/[teamId]/members/route');
      memberRoute =
        await import('@/app/api/teams/[teamId]/members/[memberId]/route');
    });

    afterAll(async () => {
      if (!db) return;
      await db.team.deleteMany({ where: { name: { endsWith: `-${stamp}` } } });
      await db.user.deleteMany({
        where: { id: { in: Object.values(users).map(u => u.id) } },
      });
      await db.$disconnect();
    });

    const read = (
      handler: Handler,
      path: string,
      as: string | null,
      tid = teamId
    ) => caller(handler, 'GET', path, { as, params: { teamId: tid } });

    describe.each([
      ['members', () => membersRoute.GET, () => `/api/teams/${teamId}/members`],
      ['team', () => teamRoute.GET, () => `/api/teams/${teamId}`],
    ])('GET %s', (_n, handler, path) => {
      it.each(['viewer', 'member'])(
        '%s sees no invitations, no token, no lastLoginAt',
        async who => {
          const res = await read(handler(), path(), who);
          expect(res.status).toBe(200);
          const text = JSON.stringify(res.body);
          expect(res.body.invitations).toBeUndefined();
          expect(text).not.toContain(SECRET_TOKEN);
          expect(text).not.toContain('"token"');
          expect(text).not.toContain('invitee-');
          expect(text).not.toContain('lastLoginAt');
        }
      );

      it.each(['owner', 'admin'])(
        '%s sees the invitations, without the token',
        async who => {
          const res = await read(handler(), path(), who);
          expect(res.status).toBe(200);
          expect(res.body.invitations).toHaveLength(1);
          expect(res.body.invitations[0].email).toBe(
            `invitee-${stamp}@example.test`
          );
          const text = JSON.stringify(res.body);
          expect(text).not.toContain(SECRET_TOKEN);
          expect(text).not.toContain('"token"');
          expect(text).not.toContain('lastLoginAt');
        }
      );

      it('is 403 for a non-member and 401 without a token', async () => {
        expect((await read(handler(), path(), 'outsider')).status).toBe(403);
        expect((await read(handler(), path(), null)).status).toBe(401);
      });
    });

    it('GET /api/teams lists no other member (email, avatar) and keeps the role', async () => {
      const res = await caller(teamsRoute.GET, 'GET', '/api/teams', {
        as: 'viewer',
      });
      expect(res.status).toBe(200);
      const mine = res.body.teams.find((t: { id: string }) => t.id === teamId);
      expect(mine.userRole).toBe('VIEWER');
      expect(mine.name).toBeTruthy();
      expect(mine.isActive).toBe(true);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('@example.test');
      expect(text).not.toContain('avatarUrl');
      expect(mine.members).toBeUndefined();
    });

    describe('the last owner under concurrency', () => {
      const params = (tid: string, mid: string) => ({
        teamId: tid,
        memberId: mid,
      });
      const owners = (tid: string) =>
        db.teamMember.count({
          where: { teamId: tid, role: 'OWNER', leftAt: null },
        });

      it('two owners leaving at the same time: one succeeds, one owner is left', async () => {
        const tid = await makeTeam('leave', {
          owner: 'OWNER',
          owner2: 'OWNER',
        });
        const results = await Promise.all([
          caller(memberRoute.DELETE, 'DELETE', `/api/teams/${tid}/members/x`, {
            as: 'owner',
            params: params(tid, memberIds['leave:owner']!),
          }),
          caller(memberRoute.DELETE, 'DELETE', `/api/teams/${tid}/members/x`, {
            as: 'owner2',
            params: params(tid, memberIds['leave:owner2']!),
          }),
        ]);
        expect(results.map(r => r.status).sort()).toEqual([200, 400]);
        expect(await owners(tid)).toBe(1);
      });

      it('two owners demoting each other at the same time: one succeeds, the other is no longer an owner (403), one owner is left', async () => {
        const tid = await makeTeam('demote', {
          owner: 'OWNER',
          owner2: 'OWNER',
        });
        const results = await Promise.all([
          caller(memberRoute.PATCH, 'PATCH', `/api/teams/${tid}/members/x`, {
            as: 'owner',
            params: params(tid, memberIds['demote:owner2']!),
            body: { role: 'MEMBER' },
          }),
          caller(memberRoute.PATCH, 'PATCH', `/api/teams/${tid}/members/x`, {
            as: 'owner2',
            params: params(tid, memberIds['demote:owner']!),
            body: { role: 'MEMBER' },
          }),
        ]);
        expect(results.map(r => r.status).sort()).toEqual([200, 403]);
        expect(await owners(tid)).toBe(1);
      });

      it('the last owner cannot leave or be demoted', async () => {
        const tid = await makeTeam('single', { owner: 'OWNER' });
        const del = await caller(
          memberRoute.DELETE,
          'DELETE',
          `/api/teams/${tid}/members/x`,
          {
            as: 'owner',
            params: params(tid, memberIds['single:owner']!),
          }
        );
        expect(del.status).toBe(400);
        const patch = await caller(
          memberRoute.PATCH,
          'PATCH',
          `/api/teams/${tid}/members/x`,
          {
            as: 'owner',
            params: params(tid, memberIds['single:owner']!),
            body: { role: 'ADMIN' },
          }
        );
        expect(patch.status).toBe(400);
        expect(await owners(tid)).toBe(1);
      });
    });

    describe('who may handle an owner, decided under the team lock', () => {
      /** Polls pg_locks until a session waits for this team's lock in this database (the request is blocked on it) */
      const waitForLockWaiter = async (tid: string) => {
        const deadline = Date.now() + 5000;
        for (;;) {
          const rows = await db.$queryRaw<
            { waiting: bigint }[]
          >`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = ${TEAM_MEMBERS_LOCK_NAMESPACE}::int::oid AND objid = hashtext(${tid})::oid AND objsubid = 2 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
          if (Number(rows[0]?.waiting ?? 0) > 0) return;
          if (Date.now() > deadline)
            throw new Error('the request never waited for the team lock');
          await new Promise(r => setTimeout(r, 20));
        }
      };

      /** Holds the team lock in another transaction, runs `request` meanwhile (it waits), applies `during`, commits. */
      const holdingLock = async <T>(
        tid: string,
        request: () => Promise<T>,
        during: (tx: Prisma.TransactionClient) => Promise<void>
      ): Promise<T> => {
        let release!: () => void;
        let locked!: () => void;
        const lockedP = new Promise<void>(r => (locked = r));
        const releaseP = new Promise<void>(r => (release = r));
        const holder = db.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TEAM_MEMBERS_LOCK_NAMESPACE}::int, hashtext(${tid}))`;
          locked();
          await releaseP;
          await during(tx);
        });
        await lockedP;
        const pending = request();
        await waitForLockWaiter(tid); // the request has made its quick checks and is queued on the lock
        release();
        await holder;
        return pending;
      };

      const live = (id: string) =>
        db.teamMember.findUniqueOrThrow({ where: { id } });

      it.each(['DELETE', 'PATCH'] as const)(
        'an ADMIN %s of a member who was promoted to OWNER meanwhile is 403 and the target stays an OWNER',
        async method => {
          const tid = await makeTeam(`race-${method}`, {
            owner: 'OWNER',
            admin: 'ADMIN',
            member: 'MEMBER',
          });
          const target = memberIds[`race-${method}:member`]!;
          const res = await holdingLock(
            tid,
            () =>
              caller(
                method === 'DELETE' ? memberRoute.DELETE : memberRoute.PATCH,
                method,
                `/api/teams/${tid}/members/x`,
                {
                  as: 'admin',
                  params: { teamId: tid, memberId: target },
                  ...(method === 'PATCH' ? { body: { role: 'VIEWER' } } : {}),
                }
              ),
            async tx => {
              await tx.teamMember.update({
                where: { id: target },
                data: { role: 'OWNER' },
              });
            }
          );
          expect(res.status).toBe(403);
          const row = await live(target);
          expect(row.role).toBe('OWNER');
          expect(row.leftAt).toBeNull();
        }
      );

      it('a caller who is demoted while the request waits is refused (403)', async () => {
        const tid = await makeTeam('race-caller', {
          owner: 'OWNER',
          admin: 'ADMIN',
          member: 'MEMBER',
        });
        const target = memberIds['race-caller:member']!;
        const res = await holdingLock(
          tid,
          () =>
            caller(
              memberRoute.DELETE,
              'DELETE',
              `/api/teams/${tid}/members/x`,
              {
                as: 'admin',
                params: { teamId: tid, memberId: target },
              }
            ),
          async tx => {
            await tx.teamMember.update({
              where: { id: memberIds['race-caller:admin']! },
              data: { role: 'MEMBER' },
            });
          }
        );
        expect(res.status).toBe(403);
        expect((await live(target)).leftAt).toBeNull();
      });

      it('the audit log of a role change holds the role read under the lock', async () => {
        const tid = await makeTeam('race-audit', {
          owner: 'OWNER',
          member: 'MEMBER',
        });
        const target = memberIds['race-audit:member']!;
        const res = await holdingLock(
          tid,
          () =>
            caller(memberRoute.PATCH, 'PATCH', `/api/teams/${tid}/members/x`, {
              as: 'owner',
              params: { teamId: tid, memberId: target },
              body: { role: 'VIEWER' },
            }),
          async tx => {
            await tx.teamMember.update({
              where: { id: target },
              data: { role: 'ADMIN' },
            });
          }
        );
        expect(res.status).toBe(200);
        const log = await db.auditLog.findFirst({
          where: { action: 'MEMBER_ROLE_CHANGED', resourceId: tid },
          orderBy: { createdAt: 'desc' },
        });
        expect((log?.details as { fromRole?: string } | null)?.fromRole).toBe(
          'ADMIN'
        );
      });
    });

    describe('the invitation token is stored as a hash', () => {
      it('the database holds no raw token; a hash looks the invitation up; a resend rotates the token', async () => {
        const sent: string[] = [];
        vi.stubEnv('APP_URL', 'http://localhost:33000');
        const { EmailService } = await import('@/app/lib/services/email');
        const spy = vi
          .spyOn(EmailService, 'sendTeamInvitation')
          .mockImplementation(async (o: { invitationUrl: string }) => {
            sent.push(new URL(o.invitationUrl).searchParams.get('token')!);
            return { success: true };
          });
        try {
          const { TeamInvitationService } =
            await import('@/app/lib/services/team-invitation');
          const tid = await makeTeam('tok', { owner: 'OWNER' });
          // the invitee has to be a user (the FK on team_invitations.email)
          const invitee = await db.user.create({
            data: {
              email: `tok-invitee-${stamp}@example.test`,
              passwordHash: 'x',
              name: 'tok',
            },
          });
          users['tokinvitee'] = { id: invitee.id, jwt: '' };
          const created = await TeamInvitationService.createInvitation(
            tid,
            invitee.email,
            users['owner']!.id
          );
          expect(created).toMatchObject({ success: true });
          const raw = sent[0]!;
          const row = await db.teamInvitation.findUniqueOrThrow({
            where: { id: created.invitationId },
          });
          expect(row.token).not.toBe(raw);
          expect(row.token).toBe(hashInvitationToken(raw));
          expect(row.token).toMatch(/^sha256:[0-9a-f]{64}$/);

          const resent = await TeamInvitationService.resendInvitation(
            created.invitationId!,
            users['owner']!.id
          );
          expect(resent.success).toBe(true);
          expect(sent[1]).toBeTruthy();
          expect(sent[1]).not.toBe(raw);
          const after = await db.teamInvitation.findUniqueOrThrow({
            where: { id: created.invitationId },
          });
          expect(after.token).toBe(hashInvitationToken(sent[1]!));
        } finally {
          spy.mockRestore();
          vi.unstubAllEnvs();
        }
      });

      it('the one-time conversion hashes a raw token, keeps its link valid, and is idempotent', async () => {
        const tid = await makeTeam('conv', { owner: 'OWNER' });
        const raw = `legacy-${stamp}`;
        const row = await db.teamInvitation.create({
          data: {
            teamId: tid,
            email: `invitee-${stamp}@example.test`,
            token: raw,
            expiresAt: new Date(Date.now() + 86_400_000),
            invitedById: users['owner']!.id,
          },
        });
        expect(await hashStoredInvitationTokens(db)).toBeGreaterThanOrEqual(1);
        const converted = await db.teamInvitation.findUniqueOrThrow({
          where: { id: row.id },
        });
        expect(converted.token).toBe(hashInvitationToken(raw));
        expect(
          await db.teamInvitation.count({
            where: { NOT: { token: { startsWith: 'sha256:' } } },
          })
        ).toBe(0);
        expect(await hashStoredInvitationTokens(db)).toBe(0);
        expect(
          (await db.teamInvitation.findUniqueOrThrow({ where: { id: row.id } }))
            .token
        ).toBe(hashInvitationToken(raw));
      });
    });
  }
);

// @vitest-environment node
/**
 * Accepting and declining a team invitation (POST /api/teams/invitations/{accept,decline}) against a real PostgreSQL:
 * who may use a token (the invited account only; every other refusal is the same 404), the unverified email (403), the
 * membership (created, restored for someone who left, left alone for an active member), the audit rows, and the races
 * (an accept against a cancel, a decline or another accept leaves one outcome, never an accepted invitation that was
 * cancelled, nor two memberships).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-invitation-response.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { newInvitationToken } from '@/app/lib/teams/invitation-digest';
import {
  previewInvitation,
  respondToInvitation,
} from '@/app/lib/teams/invitation-response';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

type Status = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED' | 'EXPIRED';
const NOT_FOUND = { status: 404, body: { error: 'Not found' } };

describe.skipIf(!url)(
  'team invitation accept / decline against PostgreSQL',
  () => {
    let db: PrismaClient;
    let accept: { POST: Handler; GET?: Handler };
    let decline: { POST: Handler };
    let service: typeof import('@/app/lib/services/team-invitation');

    const stamp = `${Date.now()}`;
    const users: Record<string, { id: string; jwt: string; email: string }> =
      {};
    const caller = callerFor(users, { clientIp: '198.51.100.88' });
    let teamId: string;

    const mkUser = async (
      name: string,
      options: { verified?: boolean; email?: string } = {}
    ) => {
      const email = options.email ?? `${name}-${stamp}@example.test`;
      const user = await db.user.create({
        data: {
          email,
          passwordHash: 'x',
          name,
          role: 'USER',
          emailVerified: options.verified ?? true,
          lastLoginAt: new Date(),
        },
      });
      users[name] = {
        id: user.id,
        email,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
    };

    /** An invitation for `invitee` (the raw token is what the mail carries; the row holds its hash). */
    const invite = async (
      invitee: string,
      over: {
        status?: Status;
        expiresAt?: Date;
        role?: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
        by?: string;
        team?: string;
      } = {}
    ) => {
      const { token, stored } = newInvitationToken();
      const row = await db.teamInvitation.create({
        data: {
          teamId: over.team ?? teamId,
          email: users[invitee]!.email,
          role: over.role ?? 'MEMBER',
          token: stored,
          status: over.status ?? 'PENDING',
          expiresAt: over.expiresAt ?? new Date(Date.now() + 86_400_000),
          invitedById: users[over.by ?? 'owner']!.id,
        },
      });
      return { token, id: row.id };
    };

    const send = (
      route: 'accept' | 'decline',
      as: string | null,
      token: string
    ) =>
      caller(
        (route === 'accept' ? accept.POST : decline.POST) as Handler,
        'POST',
        `/api/teams/invitations/${route}`,
        { as, body: { token } }
      );
    const statusOf = async (id: string) =>
      (await db.teamInvitation.findUniqueOrThrow({ where: { id } })).status;
    const memberRows = (userName: string, team = teamId) =>
      db.teamMember.findMany({
        where: { userId: users[userName]!.id, teamId: team },
      });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      delete process.env['UNIFIED_RATE_LIMITING'];
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 10 });

      for (const name of [
        'owner',
        'invitee',
        'outsider',
        'invitee2',
        'invitee3',
        'invitee4',
        'invitee5',
        'racer1',
        'racer2',
        'racer3',
        'racer4',
      ])
        await mkUser(name);
      await mkUser('unverified', { verified: false });
      // Two accounts whose emails differ only by case: the comparison is exact, like the foreign key
      await mkUser('lower', { email: `case-${stamp}@example.test` });
      await mkUser('upper', { email: `Case-${stamp}@example.test` });

      const team = await db.team.create({
        data: { name: `inv-resp-${stamp}`, slug: `inv-resp-${stamp}` },
      });
      teamId = team.id;
      await db.teamMember.create({
        data: { teamId, userId: users['owner']!.id, role: 'OWNER' },
      });

      accept = await import('@/app/api/teams/invitations/accept/route');
      decline = await import('@/app/api/teams/invitations/decline/route');
      service = await import('@/app/lib/services/team-invitation');
    });

    afterAll(async () => {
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

    describe('authentication and the body', () => {
      it('401 without a session, on both routes', async () => {
        for (const route of ['accept', 'decline'] as const) {
          const res = await send(route, null, 'whatever');
          expect(res.status).toBe(401);
        }
      });

      it('400 for a body that is not exactly { token }', async () => {
        for (const body of [{}, { token: 5 }, { token: 'a', extra: 1 }, []]) {
          const res = await caller(accept.POST, 'POST', '/x', {
            as: 'invitee',
            body,
          });
          expect(res.status).toBe(400);
        }
      });

      it('has no GET handler (the route answers 405): the link accepts nothing by itself', () => {
        expect(accept.GET).toBeUndefined();
        expect((decline as { GET?: unknown }).GET).toBeUndefined();
      });
    });

    describe('accept', () => {
      it('adds the invited account with the invited role, closes the invitation and audits it', async () => {
        const { token, id } = await invite('invitee', { role: 'VIEWER' });
        const res = await send('accept', 'invitee', token);
        expect(res).toMatchObject({ status: 200, body: { teamId } });
        const rows = await memberRows('invitee');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ role: 'VIEWER', leftAt: null });
        const row = await db.teamInvitation.findUniqueOrThrow({
          where: { id },
        });
        expect(row.status).toBe('ACCEPTED');
        expect(row.acceptedAt).not.toBeNull();
        const audit = await db.auditLog.findMany({
          where: {
            action: 'INVITATION_ACCEPTED',
            userId: users['invitee']!.id,
          },
        });
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({
          resource: 'team',
          resourceId: teamId,
          details: { invitationId: id },
        });
        const text = JSON.stringify(audit);
        expect(text).not.toContain(token);
        expect(text).not.toContain(users['invitee']!.email);
      });

      it('the same token twice: the second is the neutral 404 and adds nothing', async () => {
        const { token } = await invite('invitee2');
        expect((await send('accept', 'invitee2', token)).status).toBe(200);
        expect(await send('accept', 'invitee2', token)).toMatchObject(
          NOT_FOUND
        );
        expect(await memberRows('invitee2')).toHaveLength(1);
      });

      it('every refusal that depends on the invitation is the same 404 (and changes nothing)', async () => {
        const own = await invite('invitee3');
        const expired = await invite('invitee3', {
          expiresAt: new Date(Date.now() - 1000),
        });
        const closed = await Promise.all(
          (['ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED'] as const).map(
            status => invite('invitee3', { status })
          )
        );
        const cases: Array<[string, string | null, string]> = [
          ['an unknown token', 'invitee3', 'f'.repeat(64)],
          ['a token that is not even hex', 'invitee3', 'x y'],
          ['someone else’s account', 'outsider', own.token],
          ['an expired invitation', 'invitee3', expired.token],
          ...closed.map((c, i): [string, string | null, string] => [
            `a closed invitation (${i})`,
            'invitee3',
            c.token,
          ]),
        ];
        const answers = [];
        for (const [, who, token] of cases) {
          answers.push(await send('accept', who, token));
          answers.push(await send('decline', who, token));
        }
        for (const answer of answers) expect(answer).toMatchObject(NOT_FOUND);
        expect(await memberRows('invitee3')).toHaveLength(0);
        expect(await memberRows('outsider')).toHaveLength(0);
        expect(await statusOf(own.id)).toBe('PENDING');
      });

      it('an account whose email differs only by case is not the invitee', async () => {
        const { token, id } = await invite('lower');
        expect(await send('accept', 'upper', token)).toMatchObject(NOT_FOUND);
        expect(await send('decline', 'upper', token)).toMatchObject(NOT_FOUND);
        expect(await statusOf(id)).toBe('PENDING');
        expect((await send('accept', 'lower', token)).status).toBe(200);
      });

      it('an invitation of a deleted team is the same 404', async () => {
        const gone = await db.team.create({
          data: {
            name: `inv-gone-${stamp}`,
            slug: `inv-gone-${stamp}`,
            deletedAt: new Date(),
          },
        });
        const { token } = await invite('invitee4', { team: gone.id });
        expect(await send('accept', 'invitee4', token)).toMatchObject(
          NOT_FOUND
        );
      });

      it('an unverified email is a 403 with a code, only for the invited account, and the invitation stays', async () => {
        const { token, id } = await invite('unverified');
        const res = await send('accept', 'unverified', token);
        expect(res).toMatchObject({
          status: 403,
          body: { code: 'EMAIL_NOT_VERIFIED' },
        });
        expect(await statusOf(id)).toBe('PENDING');
        expect(await memberRows('unverified')).toHaveLength(0);
        // someone else who holds the token learns nothing about it
        expect(await send('accept', 'outsider', token)).toMatchObject(
          NOT_FOUND
        );
      });

      it('a member who had left comes back through the same row, with the invited role', async () => {
        const row = await db.teamMember.create({
          data: {
            teamId,
            userId: users['invitee5']!.id,
            role: 'MEMBER',
            leftAt: new Date(Date.now() - 86_400_000),
          },
        });
        const { token } = await invite('invitee5', { role: 'ADMIN' });
        expect((await send('accept', 'invitee5', token)).status).toBe(200);
        const rows = await memberRows('invitee5');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: row.id,
          role: 'ADMIN',
          leftAt: null,
        });
      });

      it('an active member who accepts keeps their role, and the invitation closes', async () => {
        await db.teamMember.create({
          data: { teamId, userId: users['racer4']!.id, role: 'ADMIN' },
        });
        const { token, id } = await invite('racer4', { role: 'VIEWER' });
        expect((await send('accept', 'racer4', token)).status).toBe(200);
        expect(await statusOf(id)).toBe('ACCEPTED');
        expect((await memberRows('racer4'))[0]).toMatchObject({
          role: 'ADMIN',
        });
      });
    });

    describe('decline', () => {
      it('closes the invitation for the invited account only, adds no one and audits the decliner', async () => {
        const { token, id } = await invite('racer1');
        expect(await send('decline', 'outsider', token)).toMatchObject(
          NOT_FOUND
        );
        expect(await statusOf(id)).toBe('PENDING');
        expect(await send('decline', 'racer1', token)).toMatchObject({
          status: 200,
          body: { teamId },
        });
        expect(await statusOf(id)).toBe('DECLINED');
        expect(await memberRows('racer1')).toHaveLength(0);
        const audit = await db.auditLog.findMany({
          where: { action: 'INVITATION_DECLINED', userId: users['racer1']!.id },
        });
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({ details: { invitationId: id } });
        expect(JSON.stringify(audit)).not.toContain(token);
        // and it cannot be accepted afterwards
        expect(await send('accept', 'racer1', token)).toMatchObject(NOT_FOUND);
      });

      it('does not need a verified email', async () => {
        const { token, id } = await invite('unverified');
        expect((await send('decline', 'unverified', token)).status).toBe(200);
        expect(await statusOf(id)).toBe('DECLINED');
      });
    });

    describe('the stored hash and a resent link', () => {
      it('the stored hash sent as the token is not a token: accept and decline are the neutral 404', async () => {
        const name = `hashed${stamp.slice(-5)}`;
        await mkUser(name);
        const { id } = await invite(name);
        const stored = (
          await db.teamInvitation.findUniqueOrThrow({ where: { id } })
        ).token;
        expect(stored).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(await send('accept', name, stored)).toMatchObject(NOT_FOUND);
        expect(await send('decline', name, stored)).toMatchObject(NOT_FOUND);
        expect(await statusOf(id)).toBe('PENDING');
        expect(await memberRows(name)).toHaveLength(0);
        await db.teamInvitation.update({
          where: { id },
          data: { status: 'CANCELLED' },
        });
      });

      it('after a resend the old token is a 404 and the new one accepts (one membership)', async () => {
        const name = `resent${stamp.slice(-5)}`;
        await mkUser(name);
        vi.stubEnv('APP_URL', 'http://localhost:33000');
        const { EmailService } = await import('@/app/lib/services/email');
        const sent: string[] = [];
        const spy = vi
          .spyOn(EmailService, 'sendTeamInvitation')
          .mockImplementation(async (input: { invitationUrl: string }) => {
            sent.push(new URL(input.invitationUrl).searchParams.get('token')!);
            return { success: true };
          });
        try {
          const { token, id } = await invite(name);
          const resent = await service.TeamInvitationService.resendInvitation(
            id,
            users['owner']!.id
          );
          expect(resent.success).toBe(true);
          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toBe(token);
          expect(await send('accept', name, token)).toMatchObject(NOT_FOUND);
          expect(await memberRows(name)).toHaveLength(0);
          expect(await send('accept', name, sent[0]!)).toMatchObject({
            status: 200,
            body: { teamId },
          });
          expect(await memberRows(name)).toHaveLength(1);
        } finally {
          spy.mockRestore();
          vi.unstubAllEnvs();
        }
      });
    });

    describe('the inviter must still be allowed to invite', () => {
      let n = 0;
      const fresh = async (prefix: string) => {
        const name = `${prefix}${n++}${stamp.slice(-4)}`;
        await mkUser(name);
        return name;
      };
      const inviterOf = async (role: 'OWNER' | 'ADMIN') => {
        const name = await fresh('inviter');
        const member = await db.teamMember.create({
          data: { teamId, userId: users[name]!.id, role },
        });
        return { name, memberId: member.id };
      };

      it('an inviter who left the team since: accept is the neutral 404 and adds no one; decline still works', async () => {
        const who = await inviterOf('ADMIN');
        const invitee = await fresh('left');
        const { token, id } = await invite(invitee, { by: who.name });
        await db.teamMember.update({
          where: { id: who.memberId },
          data: { leftAt: new Date() },
        });
        expect(await send('accept', invitee, token)).toMatchObject(NOT_FOUND);
        expect(await memberRows(invitee)).toHaveLength(0);
        expect(await statusOf(id)).toBe('PENDING');
        expect((await send('decline', invitee, token)).status).toBe(200);
      });

      it('an OWNER invitation whose owner was demoted to ADMIN since is the neutral 404', async () => {
        const who = await inviterOf('OWNER');
        const invitee = await fresh('demoted');
        const { token } = await invite(invitee, {
          by: who.name,
          role: 'OWNER',
        });
        await db.teamMember.update({
          where: { id: who.memberId },
          data: { role: 'ADMIN' },
        });
        expect(await send('accept', invitee, token)).toMatchObject(NOT_FOUND);
        expect(await memberRows(invitee)).toHaveLength(0);
      });

      it('an inviter who is still an owner or admin: accept is 200 (also for the role OWNER from an owner)', async () => {
        const admin = await inviterOf('ADMIN');
        const owner = await inviterOf('OWNER');
        const a = await fresh('byadmin');
        const b = await fresh('byowner');
        const ta = await invite(a, { by: admin.name });
        const tb = await invite(b, { by: owner.name, role: 'OWNER' });
        expect((await send('accept', a, ta.token)).status).toBe(200);
        expect((await send('accept', b, tb.token)).status).toBe(200);
        expect((await memberRows(b))[0]).toMatchObject({ role: 'OWNER' });
      });

      it('an ADMIN who invited for the role OWNER cannot have it accepted', async () => {
        const admin = await inviterOf('ADMIN');
        const invitee = await fresh('adminowner');
        const { token } = await invite(invitee, {
          by: admin.name,
          role: 'OWNER',
        });
        expect(await send('accept', invitee, token)).toMatchObject(NOT_FOUND);
      });

      it('a SUPER_ADMIN who is not a member may have invited; a deleted inviter may not', async () => {
        const sup = await fresh('super');
        await db.user.update({
          where: { id: users[sup]!.id },
          data: { role: 'SUPER_ADMIN' },
        });
        const a = await fresh('bysuper');
        expect(
          (await send('accept', a, (await invite(a, { by: sup })).token)).status
        ).toBe(200);
        // a deleted account that is still an ADMIN of the team (the membership alone would allow it)
        const gone = await fresh('gone');
        await db.teamMember.create({
          data: { teamId, userId: users[gone]!.id, role: 'ADMIN' },
        });
        const b = await fresh('bygone');
        const { token } = await invite(b, { by: gone });
        await db.user.update({
          where: { id: users[gone]!.id },
          data: { deletedAt: new Date() },
        });
        expect(await send('accept', b, token)).toMatchObject(NOT_FOUND);
      });
    });

    describe('previewInvitation', () => {
      it('ready for the invited account, with the team and the role', async () => {
        const name = `prev${stamp.slice(-5)}`;
        await mkUser(name);
        const { token } = await invite(name, { role: 'VIEWER' });
        const result = await previewInvitation(token, users[name]!.id);
        expect(result).toMatchObject({ kind: 'ready', role: 'VIEWER' });
        expect(result.kind === 'ready' && result.teamName).toContain(
          'inv-resp-'
        );
      });

      it('not-found once the inviter left the team (the same rule as accepting)', async () => {
        const inviter = `prevleft${stamp.slice(-5)}`;
        await mkUser(inviter);
        const member = await db.teamMember.create({
          data: { teamId, userId: users[inviter]!.id, role: 'ADMIN' },
        });
        const name = `prevleftee${stamp.slice(-5)}`;
        await mkUser(name);
        const { token } = await invite(name, { by: inviter });
        expect(await previewInvitation(token, users[name]!.id)).toMatchObject({
          kind: 'ready',
        });
        await db.teamMember.update({
          where: { id: member.id },
          data: { leftAt: new Date() },
        });
        expect(await previewInvitation(token, users[name]!.id)).toEqual({
          kind: 'not-found',
        });
      });

      it('email-unverified for the invited account whose email is not verified', async () => {
        const { token } = await invite('unverified');
        expect(await previewInvitation(token, users['unverified']!.id)).toEqual(
          {
            kind: 'email-unverified',
          }
        );
      });

      it('not-found for another account, an unknown token, an expired invitation and a deleted team', async () => {
        const { token } = await invite('invitee3');
        expect(await previewInvitation(token, users['outsider']!.id)).toEqual({
          kind: 'not-found',
        });
        expect(
          await previewInvitation('0'.repeat(64), users['invitee3']!.id)
        ).toEqual({
          kind: 'not-found',
        });
        const expired = await invite('invitee3', {
          expiresAt: new Date(Date.now() - 1000),
        });
        expect(
          await previewInvitation(expired.token, users['invitee3']!.id)
        ).toEqual({ kind: 'not-found' });
        const gone = await db.team.create({
          data: {
            name: `inv-prev-gone-${stamp}`,
            slug: `inv-prev-gone-${stamp}`,
            deletedAt: new Date(),
          },
        });
        const inGone = await invite('invitee3', { team: gone.id });
        expect(
          await previewInvitation(inGone.token, users['invitee3']!.id)
        ).toEqual({ kind: 'not-found' });
      });
    });

    describe('the retry after a unique violation', () => {
      it('a first transaction that fails with P2002 is run once more, and the answer is ok', async () => {
        const name = `retry${stamp.slice(-5)}`;
        await mkUser(name);
        const { token, id } = await invite(name);
        let calls = 0;
        const flaky = {
          $transaction: ((
            ...args: Parameters<PrismaClient['$transaction']>
          ) => {
            calls += 1;
            if (calls === 1)
              return Promise.reject(
                Object.assign(new Error('unique'), { code: 'P2002' })
              );
            return (db.$transaction as (...a: unknown[]) => unknown)(...args);
          }) as PrismaClient['$transaction'],
        };
        const result = await respondToInvitation(
          'accept',
          token,
          users[name]!.id,
          {},
          new Date(),
          flaky
        );
        expect(result).toEqual({ kind: 'ok', teamId });
        expect(calls).toBe(2);
        expect(await memberRows(name)).toHaveLength(1);
        expect(await statusOf(id)).toBe('ACCEPTED');
      });

      it('any other error is not retried', async () => {
        let calls = 0;
        const broken = {
          $transaction: (() => {
            calls += 1;
            return Promise.reject(new Error('down'));
          }) as unknown as PrismaClient['$transaction'],
        };
        await expect(
          respondToInvitation('accept', 'x', 'y', {}, new Date(), broken)
        ).rejects.toThrow('down');
        expect(calls).toBe(1);
      });
    });

    describe('two pending invitations of one address', () => {
      it('accepted at the same time: both are 200, one membership, both closed', async () => {
        const name = `dup${stamp.slice(-5)}`;
        await mkUser(name);
        const one = await invite(name);
        const two = await invite(name, { role: 'VIEWER' });
        const answers = await Promise.all([
          send('accept', name, one.token),
          send('accept', name, two.token),
        ]);
        expect(answers.map(a => a.status)).toEqual([200, 200]);
        expect(await memberRows(name)).toHaveLength(1);
        expect(await statusOf(one.id)).toBe('ACCEPTED');
        expect(await statusOf(two.id)).toBe('ACCEPTED');
      });
    });

    describe('races', () => {
      /** A transaction that holds its writes until `release()`: the other request has to wait for the row lock. */
      const holding = async (write: (tx: PrismaClient) => Promise<void>) => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        let ready!: () => void;
        const written = new Promise<void>(resolve => (ready = resolve));
        const done = db.$transaction(async tx => {
          await write(tx as unknown as PrismaClient);
          ready();
          await gate;
        });
        await written;
        return { release, done };
      };
      const settle = (ms = 400) =>
        new Promise(resolve => setTimeout(resolve, ms));

      it('an accept that waits for a cancel that commits first finds nothing to accept', async () => {
        const { token, id } = await invite('racer2');
        const cancel = await holding(async tx => {
          await tx.teamInvitation.update({
            where: { id },
            data: { status: 'CANCELLED' },
          });
        });
        const pending = send('accept', 'racer2', token);
        await settle();
        cancel.release();
        await cancel.done;
        expect(await pending).toMatchObject(NOT_FOUND);
        expect(await statusOf(id)).toBe('CANCELLED');
        expect(await memberRows('racer2')).toHaveLength(0);
      });

      it('an accept that waits for a decline that commits first finds nothing to accept', async () => {
        const { token, id } = await invite('racer2');
        const other = await holding(async tx => {
          await tx.teamInvitation.update({
            where: { id },
            data: { status: 'DECLINED' },
          });
        });
        const pending = send('accept', 'racer2', token);
        await settle();
        other.release();
        await other.done;
        expect(await pending).toMatchObject(NOT_FOUND);
        expect(await memberRows('racer2')).toHaveLength(0);
      });

      it('a cancel that read the invitation as pending cannot overwrite an accept that committed meanwhile', async () => {
        const { id } = await invite('racer3');
        // the accept's transaction is open (its writes not yet visible), so the cancel's read still sees PENDING
        const accepting = await holding(async tx => {
          await tx.teamInvitation.update({
            where: { id },
            data: { status: 'ACCEPTED', acceptedAt: new Date() },
          });
          await tx.teamMember.create({
            data: { teamId, userId: users['racer3']!.id, role: 'MEMBER' },
          });
        });
        const cancelling = service.TeamInvitationService.cancelInvitation(
          id,
          users['owner']!.id
        );
        await settle();
        accepting.release();
        await accepting.done;
        expect(await cancelling).toEqual({
          success: false,
          error: 'Can only cancel pending invitations',
        });
        expect(await statusOf(id)).toBe('ACCEPTED');
        expect(await memberRows('racer3')).toHaveLength(1);
      });

      it('two accepts of one token that both wait for the row lock: one 200, one 404, one membership', async () => {
        const name = `twice${stamp.slice(-4)}`;
        await mkUser(name);
        const { token, id } = await invite(name);
        // the row is held (SELECT ... FOR UPDATE) until both requests have read it as pending and are waiting for it
        const lock = await holding(async tx => {
          await tx.$queryRaw`SELECT id FROM team_invitations WHERE id = ${id} FOR UPDATE`;
        });
        const pending = Promise.all([
          send('accept', name, token),
          send('accept', name, token),
        ]);
        await settle(800);
        lock.release();
        await lock.done;
        const answers = await pending;
        expect(answers.map(a => a.status).sort()).toEqual([200, 404]);
        expect(await memberRows(name)).toHaveLength(1);
        expect(await statusOf(id)).toBe('ACCEPTED');
      });

      it('an accept and a cancel started together end in one consistent outcome (repeated)', async () => {
        for (let i = 0; i < 12; i++) {
          const name = `mix${i}${stamp.slice(-4)}`;
          await mkUser(name);
          const { token, id } = await invite(name);
          const [accepted, cancelled] = await Promise.all([
            send('accept', name, token),
            service.TeamInvitationService.cancelInvitation(
              id,
              users['owner']!.id
            ),
          ]);
          const status = await statusOf(id);
          const members = await memberRows(name);
          if (status === 'ACCEPTED') {
            expect(accepted.status).toBe(200);
            expect(cancelled.success).toBe(false);
            expect(members).toHaveLength(1);
          } else {
            expect(status).toBe('CANCELLED');
            expect(accepted.status).toBe(404);
            expect(cancelled.success).toBe(true);
            expect(members).toHaveLength(0);
          }
        }
      });
    });

    it('the audit rows hold the invitation id and nothing else', async () => {
      const rows = await db.auditLog.findMany({
        where: {
          action: { in: ['INVITATION_ACCEPTED', 'INVITATION_DECLINED'] },
          userId: { in: Object.values(users).map(u => u.id) },
        },
      });
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows)
        expect(Object.keys(row.details as object)).toEqual(['invitationId']);
    });
  }
);

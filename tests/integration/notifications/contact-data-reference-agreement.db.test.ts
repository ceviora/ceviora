// @vitest-environment node
/**
 * The invitation retention keeps its due moment in two places: the delete condition (expiredTeamInvitations) and the
 * gauge's reference (invitationReference). For every status, a row whose due moment is past and whose other date is
 * recent must be both counted by the gauge and deleted by the job; one whose due moment is recent must be neither.
 * A change to one of the two that is not made to the other fails here.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/notifications/contact-data-reference-agreement.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  contactDataOverdueAge,
  pruneContactData,
  refreshContactDataMetrics,
} from '@/app/lib/teams/contact-data-retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

type Status = 'PENDING' | 'EXPIRED' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED';
/** Which column dates each status (the documented rule): the due moment is that column plus 30 days. */
const DUE_BY: Record<Status, 'expiresAt' | 'updatedAt'> = {
  PENDING: 'expiresAt',
  EXPIRED: 'expiresAt',
  ACCEPTED: 'updatedAt',
  DECLINED: 'updatedAt',
  CANCELLED: 'updatedAt',
};

describe.skipIf(!url)(
  'invitation retention: the gauge and the delete agree',
  () => {
    let db: PrismaClient;
    let teamId: string;
    let userId: string;
    const stamp = `${Date.now()}`;
    const emails: string[] = [];

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      userId = (
        await db.user.create({
          data: {
            email: `agree-${stamp}@example.test`,
            passwordHash: 'x',
            name: 'a',
          },
        })
      ).id;
      teamId = (
        await db.team.create({
          data: { name: `agree-${stamp}`, slug: `agree-${stamp}` },
        })
      ).id;
    });

    afterAll(async () => {
      if (!db) return;
      await db.team.deleteMany({ where: { id: teamId } });
      await db.user.deleteMany({
        where: { OR: [{ id: userId }, { email: { in: emails } }] },
      });
      await db.$disconnect();
    });

    const gauge = async () =>
      (await contactDataOverdueAge.get()).values.find(
        v => v.labels['table'] === 'team_invitations'
      )?.value;

    const invite = async (status: Status, updatedAt: Date, expiresAt: Date) => {
      const email = `ga-${randomUUID()}@example.test`;
      emails.push(email);
      await db.user.create({ data: { email, passwordHash: 'x', name: 'i' } });
      const row = await db.teamInvitation.create({
        data: {
          teamId,
          email,
          token: `t-${randomUUID()}`,
          status,
          expiresAt,
          invitedById: userId,
        },
      });
      await db.$executeRaw`UPDATE team_invitations SET "updatedAt" = ${updatedAt} WHERE id = ${row.id}`;
      return row.id;
    };

    it.each(Object.keys(DUE_BY) as Status[])(
      '%s: due by its own column, counted and deleted together',
      async status => {
        await db.teamInvitation.deleteMany({ where: { teamId } });
        const byUpdated = DUE_BY[status] === 'updatedAt';
        // past due by the column that dates this status (35 days), recent by the other one (1 day)
        const due = await invite(
          status,
          byUpdated ? ago(35) : ago(1),
          byUpdated ? ago(1) : ago(35)
        );
        // recent by the column that dates this status, long past by the other one: neither counted nor deleted
        const kept = await invite(
          status,
          byUpdated ? ago(1) : ago(90),
          byUpdated ? ago(90) : ago(1)
        );

        await refreshContactDataMetrics(db, NOW);
        expect(await gauge()).toBeCloseTo(5, 3);

        await pruneContactData(db, { now: NOW });
        const left = await db.teamInvitation.findMany({
          where: { teamId },
          select: { id: true },
        });
        expect(left.map(r => r.id)).toEqual([kept]);
        expect(left.map(r => r.id)).not.toContain(due);

        await refreshContactDataMetrics(db, NOW);
        expect(await gauge()).toBe(0);
      }
    );
  }
);

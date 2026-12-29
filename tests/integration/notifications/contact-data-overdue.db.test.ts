// @vitest-environment node
/**
 * The overdue gauge of the contact-data retention against a real PostgreSQL, with dates relative to a fixed `now`: the
 * value is the days since the oldest row that is still there came due, 0 after the job ran, and the query is the
 * retention's own condition.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/notifications/contact-data-overdue.db.test.ts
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

describe.skipIf(!url)('contact data overdue gauge', () => {
  let db: PrismaClient;
  let teamId: string;
  let userId: string;
  let settingId: string;
  const stamp = `${Date.now()}`;
  const emails: string[] = [];

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    userId = (
      await db.user.create({
        data: {
          email: `gauge-${stamp}@example.test`,
          passwordHash: 'x',
          name: 'g',
        },
      })
    ).id;
    teamId = (
      await db.team.create({
        data: { name: `gauge-${stamp}`, slug: `gauge-${stamp}` },
      })
    ).id;
    settingId = (
      await db.notificationSetting.create({
        data: { userId, channel: 'SLACK', settings: {} },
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

  const value = async (table: string) =>
    (await contactDataOverdueAge.get()).values.find(
      v => v.labels['table'] === table
    )?.value;
  const clear = async () => {
    await db.notificationLog.deleteMany({ where: { settingId } });
    await db.teamInvitation.deleteMany({ where: { teamId } });
  };
  const log = (createdAt: Date) =>
    db.notificationLog.create({
      data: {
        settingId,
        channel: 'SLACK',
        recipient: `r-${randomUUID()}`,
        content: 'c',
        createdAt,
      },
    });
  const invite = async (
    status: 'PENDING' | 'ACCEPTED' | 'EXPIRED',
    updatedAt: Date,
    expiresAt: Date
  ) => {
    const email = `gi-${randomUUID()}@example.test`;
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
  };

  it('is 0 when nothing is past its retention, and 0 for a row exactly at its end', async () => {
    await clear();
    await log(ago(10));
    await log(ago(30));
    await refreshContactDataMetrics(db, NOW);
    expect(await value('notification_logs')).toBe(0);
    expect(await value('team_invitations')).toBe(0);
  });

  it('is the days since the oldest row came due, for each table', async () => {
    await clear();
    await log(ago(40));
    await log(ago(36));
    await invite('ACCEPTED', ago(33), ago(1));
    await invite('PENDING', ago(1), ago(38));
    await invite('EXPIRED', ago(90), ago(31));
    await refreshContactDataMetrics(db, NOW);
    // logs: 40 - 30; invitations: the PENDING one ran out 38 days ago (8 days past), the ACCEPTED one 3
    expect(await value('notification_logs')).toBeCloseTo(10, 3);
    expect(await value('team_invitations')).toBeCloseTo(8, 3);
  });

  it('is 0 again after the retention job ran', async () => {
    await pruneContactData(db, { now: NOW });
    await refreshContactDataMetrics(db, NOW);
    expect(await value('notification_logs')).toBe(0);
    expect(await value('team_invitations')).toBe(0);
  });

  it('plans the log query on the createdAt index (EXPLAIN)', async () => {
    // the table is tiny here, so the planner would pick a sequential scan: turn that off to see that the index can serve
    const plan = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      return tx.$queryRawUnsafe<Array<Record<string, string>>>(
        `EXPLAIN SELECT MIN(a."createdAt") FROM notification_logs a WHERE a."createdAt" < $1`,
        new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000)
      );
    });
    const text = plan.map(r => r['QUERY PLAN']).join('\n');
    if (process.env['PRINT_PLAN']) console.log(text);
    expect(text).toContain('notification_logs_createdAt_idx');
  });
});

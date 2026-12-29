// @vitest-environment node
/**
 * Contact data retention and the credentials cleanup against a real PostgreSQL, with dates relative to a fixed `now`.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/notifications/contact-data-retention.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { pruneContactData } from '@/app/lib/teams/contact-data-retention';
import {
  cleanupLoggedRecipients,
  cleanupNotificationCredentials,
} from '@/app/lib/notifications/credentials-cleanup';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');
const ago = (days: number, extraMs = 0) =>
  new Date(NOW.getTime() - days * DAY - extraMs);
const ahead = (days: number) => new Date(NOW.getTime() + days * DAY);

describe.skipIf(!url)('contact data retention and cleanup', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  let userId: string;
  let teamId: string;
  let inviteeEmails: string[] = [];
  let slackSetting: string;
  let webhookSetting: string;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const mk = async (name: string) =>
      db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
    userId = (await mk('owner')).id;
    const team = await db.team.create({
      data: { name: `ret-${stamp}`, slug: `ret-${stamp}` },
    });
    teamId = team.id;
    slackSetting = (
      await db.notificationSetting.create({
        data: { userId, channel: 'SLACK', settings: {} },
      })
    ).id;
    webhookSetting = (
      await db.notificationSetting.create({
        data: { userId, channel: 'WEBHOOK', settings: {} },
      })
    ).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.auditLog.deleteMany({ where: { resourceId: teamId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: {
        OR: [{ id: userId }, { email: { in: inviteeEmails } }],
      },
    });
    await db.$disconnect();
  });

  const log = async (
    createdAt: Date,
    over: { channel?: 'SLACK' | 'WEBHOOK' | 'EMAIL'; recipient?: string } = {}
  ) =>
    (
      await db.notificationLog.create({
        data: {
          settingId: over.channel === 'WEBHOOK' ? webhookSetting : slackSetting,
          channel: over.channel ?? 'SLACK',
          recipient: over.recipient ?? `r-${randomUUID()}`,
          content: 'c',
          createdAt,
        },
      })
    ).id;

  const invite = async (
    status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELLED' | 'EXPIRED',
    updatedAt: Date,
    expiresAt: Date
  ) => {
    // team_invitations.email is a foreign key to users.email
    const email = `inv-${randomUUID()}@example.test`;
    inviteeEmails.push(email);
    await db.user.create({ data: { email, passwordHash: 'x', name: 'i' } });
    const id = (
      await db.teamInvitation.create({
        data: {
          teamId,
          email,
          token: `t-${randomUUID()}`,
          status,
          expiresAt,
          invitedById: userId,
        },
      })
    ).id;
    // @updatedAt is set by Prisma on create: write the test's value directly
    await db.$executeRaw`UPDATE team_invitations SET "updatedAt" = ${updatedAt} WHERE id = ${id}`;
    return id;
  };
  const logExists = async (id: string) =>
    (await db.notificationLog.findUnique({ where: { id } })) !== null;
  const invExists = async (id: string) =>
    (await db.teamInvitation.findUnique({ where: { id } })) !== null;

  it('deletes logs older than 30 days and keeps the others (boundary)', async () => {
    const old = await log(ago(30, 1000));
    const exactly = await log(ago(30));
    const fresh = await log(ago(29));
    await pruneContactData(db, { now: NOW });
    expect(await logExists(old)).toBe(false);
    expect(await logExists(exactly)).toBe(true);
    expect(await logExists(fresh)).toBe(true);
  });

  it('deletes finished invitations by updatedAt and pending ones by expiresAt', async () => {
    const doneOld = await invite('ACCEPTED', ago(31), ahead(5));
    const declinedOld = await invite('DECLINED', ago(45), ago(40));
    const doneFresh = await invite('CANCELLED', ago(29), ago(40));
    const pendingDead = await invite('PENDING', ago(1), ago(31));
    const pendingLapsedRecently = await invite('PENDING', ago(90), ago(29));
    const pendingLive = await invite('PENDING', ago(90), ahead(3));
    const expiredLongAgo = await invite('EXPIRED', ago(1), ago(31));
    const expiredRecently = await invite('EXPIRED', ago(90), ago(29));
    await pruneContactData(db, { now: NOW });
    expect(await invExists(doneOld)).toBe(false);
    expect(await invExists(declinedOld)).toBe(false);
    expect(await invExists(doneFresh)).toBe(true);
    expect(await invExists(pendingDead)).toBe(false);
    expect(await invExists(pendingLapsedRecently)).toBe(true);
    expect(await invExists(pendingLive)).toBe(true);
    // an EXPIRED row is dated by its expiry, not by the moment it was marked EXPIRED
    expect(await invExists(expiredLongAgo)).toBe(false);
    expect(await invExists(expiredRecently)).toBe(true);
  });

  describe('the credentials cleanup', () => {
    const webhookUrl = () =>
      `https://hooks.example.test/services/${randomUUID()}`;

    it('dry-run counts only; --apply masks the recipients and empties the headers; a second run finds nothing', async () => {
      const slackLog = await log(ago(1), {
        channel: 'SLACK',
        recipient: webhookUrl(),
      });
      const hookLog = await log(ago(1), {
        channel: 'WEBHOOK',
        recipient: webhookUrl(),
      });
      const emailLog = await log(ago(1), {
        channel: 'EMAIL',
        recipient: 'person@example.test',
      });
      const before = await db.notificationLog.findMany({
        where: { id: { in: [slackLog, hookLog, emailLog] } },
        orderBy: { id: 'asc' },
      });
      await db.notificationSetting.update({
        where: { id: webhookSetting },
        data: {
          settings: {
            url: 'https://hooks.example.test/x',
            headers: { Authorization: 'x' },
          },
        },
      });

      const dry = await cleanupNotificationCredentials(db, false);
      expect(dry.recipients).toBeGreaterThanOrEqual(2);
      expect(dry.headers).toBe(1);
      const afterDry = await db.notificationLog.findMany({
        where: { id: { in: [slackLog, hookLog, emailLog] } },
        orderBy: { id: 'asc' },
      });
      expect(afterDry).toEqual(before);
      expect(
        (
          await db.notificationSetting.findUniqueOrThrow({
            where: { id: webhookSetting },
          })
        ).settings
      ).toMatchObject({ headers: { Authorization: 'x' } });

      const applied = await cleanupNotificationCredentials(db, true);
      expect(applied).toEqual(dry);
      const slackRow = await db.notificationLog.findUniqueOrThrow({
        where: { id: slackLog },
      });
      expect(slackRow.recipient).not.toBe(
        before.find(r => r.id === slackLog)!.recipient
      );
      expect(slackRow.recipient).not.toContain(
        before.find(r => r.id === slackLog)!.recipient.slice(-36, -4)
      );
      const emailRow = await db.notificationLog.findUniqueOrThrow({
        where: { id: emailLog },
      });
      expect(emailRow.recipient).toBe('person@example.test');
      const settings = (
        await db.notificationSetting.findUniqueOrThrow({
          where: { id: webhookSetting },
        })
      ).settings as Record<string, unknown>;
      expect(settings['headers']).toEqual({});
      expect(settings['url']).toBe('https://hooks.example.test/x');

      expect(await cleanupNotificationCredentials(db, false)).toEqual({
        recipients: 0,
        headers: 0,
        auditEmails: 0,
      });
      expect(await cleanupNotificationCredentials(db, true)).toEqual({
        recipients: 0,
        headers: 0,
        auditEmails: 0,
      });
    });

    it('pages by id: a row deleted between two pages does not stop the walk (batch of 2)', async () => {
      const originals = new Map<string, string>();
      for (let i = 0; i < 5; i++) {
        const recipient = webhookUrl();
        originals.set(
          await log(ago(1), { channel: 'SLACK', recipient }),
          recipient
        );
      }
      let pages = 0;
      let deleted: string | undefined;
      const wrapped = {
        notificationLog: {
          findMany: async (
            args: Parameters<typeof db.notificationLog.findMany>[0]
          ) => {
            const rows = await db.notificationLog.findMany(args);
            // the row a cursor-based walk would continue from disappears after the first page
            if (++pages === 1 && rows.length > 0) {
              deleted = rows[rows.length - 1]!.id;
              await db.notificationLog.delete({ where: { id: deleted } });
            }
            return rows;
          },
          updateMany: (
            args: Parameters<typeof db.notificationLog.updateMany>[0]
          ) => db.notificationLog.updateMany(args),
        },
      };
      await cleanupLoggedRecipients(wrapped as never, true, 2);
      const rows = await db.notificationLog.findMany({
        where: { id: { in: [...originals.keys()] } },
      });
      expect(rows).toHaveLength(
        originals.size - (originals.has(deleted!) ? 1 : 0)
      );
      for (const row of rows)
        expect(row.recipient).not.toBe(originals.get(row.id));
      expect(await cleanupLoggedRecipients(db, false)).toBe(0);
      expect(pages).toBeGreaterThan(2);
      expect(deleted).toBeDefined();
    });

    it('removes the email from the invitation events of the audit log, and nothing else', async () => {
      const mk = async (action: string, details: Record<string, unknown>) =>
        (
          await db.auditLog.create({
            data: { action, resource: 'team', resourceId: teamId, details },
          })
        ).id;
      const sent = await mk('INVITATION_SENT', {
        email: 'a@example.test',
        invitationId: 'i1',
        role: 'MEMBER',
      });
      const declined = await mk('INVITATION_DECLINED', {
        email: 'b@example.test',
      });
      const cancelled = await mk('INVITATION_CANCELLED', {
        email: 'c@example.test',
        invitationId: 'i3',
      });
      const clean = await mk('INVITATION_SENT', { invitationId: 'i4' });
      const other = await mk('MEMBER_ADDED', { email: 'd@example.test' });
      const read = async (id: string) =>
        (await db.auditLog.findUniqueOrThrow({ where: { id } })).details;

      const dry = await cleanupNotificationCredentials(db, false);
      expect(dry.auditEmails).toBe(3);
      expect(await read(sent)).toHaveProperty('email');

      await cleanupNotificationCredentials(db, true);
      expect(await read(sent)).toEqual({ invitationId: 'i1', role: 'MEMBER' });
      expect(await read(declined)).toEqual({});
      expect(await read(cancelled)).toEqual({ invitationId: 'i3' });
      expect(await read(clean)).toEqual({ invitationId: 'i4' });
      expect(await read(other)).toEqual({ email: 'd@example.test' });
      expect(
        (await cleanupNotificationCredentials(db, false)).auditEmails
      ).toBe(0);
      expect((await cleanupNotificationCredentials(db, true)).auditEmails).toBe(
        0
      );
    });
  });
});

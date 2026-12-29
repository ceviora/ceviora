// @vitest-environment node
/**
 * A vendor that a team picks today, and the news that was stored before: the breach of two months ago is on the screen and
 * is not announced, the one of last week is both, and one of a hundred days ago is neither. An article whose feed gave a date
 * in the future counts from when it was stored, so an old one is not announced either. Against a real PostgreSQL
 * (VENDOR_IT_DATABASE_URL, as vendor-news-odd-date.db.test.ts says).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)(
  'a vendor picked after its breach was in the news',
  () => {
    let db: PrismaClient;
    const stamp = `${Date.now()}`;
    const name = `Latepick${stamp}`;
    const now = new Date();
    let sourceId: string;
    let vendorId: string;
    let teamId: string;
    let userId: string;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url!, max: 3 });
      sourceId = (
        await db.securityNewsSource.create({
          data: {
            name: `late-${stamp}`,
            type: 'RSS',
            registeredAt: new Date(),
          },
        })
      ).id;
      for (const age of [7, 60, 100]) {
        const at = new Date(now.getTime() - age * DAY);
        await db.securityNews.create({
          data: {
            title: `${name} breach ${age} days ago`,
            url: `https://news.example/${stamp}/${age}`,
            externalId: `${stamp}-${age}`,
            publishedAt: at,
            createdAt: at,
            sourceId,
          },
        });
      }
      const stored = new Date(now.getTime() - 80 * DAY);
      await db.securityNews.create({
        data: {
          title: `${name} breach dated in the future`,
          url: `https://news.example/${stamp}/future`,
          externalId: `${stamp}-future`,
          publishedAt: new Date(now.getTime() + 200 * DAY),
          createdAt: stored,
          sourceId,
        },
      });
      userId = (
        await db.user.create({
          data: {
            email: `late-${stamp}@example.com`,
            name: 'Late',
            passwordHash: 'x',
          },
        })
      ).id;
      teamId = (
        await db.team.create({
          data: {
            name: `late-${stamp}`,
            slug: `late-${stamp}`,
            members: { create: { userId, role: 'OWNER' } },
          },
        })
      ).id;
      vendorId = (
        await db.saasVendor.create({
          data: { slug: `late-${stamp}`, displayName: name, aliases: [name] },
        })
      ).id;
      await db.teamVendor.create({ data: { teamId, vendorId } });
    });
    afterAll(async () => {
      if (!db) return;
      await db.teamIncidentNotice.deleteMany({ where: { teamId } });
      await db.vendorIncident.deleteMany({ where: { vendorId } });
      await db.teamVendor.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      await db.user.delete({ where: { id: userId } });
      await db.saasVendor.delete({ where: { id: vendorId } });
      await db.securityNewsSource.delete({ where: { id: sourceId } });
      await db.$disconnect();
    });

    it('shows the breaches of the last 90 days, and announces only the recent one', async () => {
      const { ingestVendorNews, loadVendors } =
        await import('@/app/lib/vendors/incidents');
      const { createPendingNotices } = await import('@/app/lib/vendors/notify');
      const { listTeamIncidents } = await import('@/app/lib/vendors/service');
      const run = async () => {
        await ingestVendorNews(db, await loadVendors(db), { now });
        await createPendingNotices(db, now);
        const list = await listTeamIncidents(db, userId, teamId, now);
        return list!.incidents.map(i => [i.title, i.notice !== null]);
      };
      const shown = [
        [`${name} breach 7 days ago`, true],
        [`${name} breach 60 days ago`, false],
        [`${name} breach dated in the future`, false],
      ];
      expect(await run()).toEqual(shown);
      expect(await run()).toEqual(shown);
    });
  }
);

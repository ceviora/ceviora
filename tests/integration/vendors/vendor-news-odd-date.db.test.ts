// @vitest-environment node
/**
 * From a news feed to the notice of a team, against a real PostgreSQL: which items without a readable date are announced.
 * No network: fetch and DNS are injected.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/vendor-news-odd-date.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['VENDOR_IT_DATABASE_URL'];

describe.skipIf(!url)('a news item without a readable date', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  const name = `Oddco${stamp}`;
  let sourceId: string;
  let vendorId: string;
  let teamId: string;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 3 });
    sourceId = (
      await db.securityNewsSource.create({
        data: {
          name: `odd-${stamp}`,
          type: 'RSS',
          url: 'https://www.cisa.gov/odd.xml',
          registeredAt: new Date(),
        },
      })
    ).id;
    vendorId = (
      await db.saasVendor.create({
        data: { slug: `odd-${stamp}`, displayName: name, aliases: [name] },
      })
    ).id;
    teamId = (
      await db.team.create({
        data: { name: `odd-${stamp}`, slug: `odd-${stamp}` },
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
    await db.saasVendor.delete({ where: { id: vendorId } });
    await db.securityNewsSource.delete({ where: { id: sourceId } });
    await db.$disconnect();
  });

  const read = async (guid: string, pubDate: string) => {
    const { loadRegisteredFeed } = await import('@/app/lib/news/feeds');
    const feed = (await loadRegisteredFeed(db, sourceId))!;
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const { ingestVendorNews, loadVendors } =
      await import('@/app/lib/vendors/incidents');
    const { createPendingNotices } = await import('@/app/lib/vendors/notify');
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>${name} confirms a data breach</title><guid>${guid}</guid><link>https://www.cisa.gov/${guid}</link>${pubDate && `<pubDate>${pubDate}</pubDate>`}</item></channel></rss>`;
    await new RSSCrawler({
      robots: { assertAllowed: async () => undefined },
      fetchImpl: (async () => new Response(xml)) as typeof fetch,
      lookup: async () => [{ address: '93.184.216.34' }],
      validators: { get: async () => null, set: vi.fn(), delete: vi.fn() },
    }).syncAll([feed]);
    await ingestVendorNews(db, await loadVendors(db));
    await createPendingNotices(db);
    return {
      incidents: await db.vendorIncident.count({ where: { vendorId } }),
      notices: await db.teamIncidentNotice.count({ where: { teamId } }),
      source: await db.securityNewsSource.findUniqueOrThrow({
        where: { id: sourceId },
        select: { lastFetchStatus: true },
      }),
    };
  };

  it('is announced only when it came after a recent good read', async () => {
    // the first read since the registration: nothing says how old it is
    expect(await read('first', '')).toEqual({
      incidents: 1,
      notices: 0,
      source: { lastFetchStatus: 'ok' },
    });
    // it was not there at the read before
    expect(await read('new', '')).toMatchObject({ incidents: 2, notices: 1 });
    expect(await read('odd', 'nonsense')).toMatchObject({
      incidents: 3,
      notices: 2,
    });
    // an old date in a zone of letters is an old date
    expect(await read('old', 'Tue, 10 Mar 2020 09:00:00 JST')).toMatchObject({
      incidents: 4,
      notices: 2,
    });
    // the feed was not read for longer than the window of the notices
    await db.securityNewsSource.update({
      where: { id: sourceId },
      data: { lastSuccessAt: new Date(Date.now() - 15 * 86_400_000) },
    });
    expect(await read('gap', '')).toMatchObject({ incidents: 5, notices: 2 });
  });
});

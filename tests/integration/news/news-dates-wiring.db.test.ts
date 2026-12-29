// @vitest-environment node
/**
 * The date rules of news items through the whole crawler: the real rss-parser, the feeds as the scheduled run loads them, a
 * real PostgreSQL. No network: fetch and DNS are injected.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/news/news-dates-wiring.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const LAST = new Date('2026-12-24T11:30:00Z');
const FEED_URL = 'https://www.cisa.gov/dates-wiring.xml';

const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${[
  ['good', '2026-12-20T09:00:00Z'],
  ['bad', 'nonsense'],
]
  .map(
    ([id, date]) =>
      `<entry><id>${id}</id><title>${id}</title><link href="https://www.cisa.gov/${id}"/><published>${date}</published></entry>`
  )
  .join('')}</feed>`;
const RSS1 = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>t</title></channel><item><title>rdf</title><link>https://www.cisa.gov/rdf</link><dc:date>2026-12-21T09:00:00Z</dc:date></item></rdf:RDF>`;

describe.skipIf(!url)('the dates of news items, through the crawler', () => {
  let db: PrismaClient;
  let sourceId: string;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 3 });
    sourceId = (
      await db.securityNewsSource.create({
        data: {
          name: `dates-${Date.now()}`,
          type: 'RSS',
          url: FEED_URL,
          registeredAt: new Date('2026-12-01T00:00:00Z'),
          lastSuccessAt: LAST,
        },
      })
    ).id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.securityNewsSource.delete({ where: { id: sourceId } });
    await db.$disconnect();
  });

  const run = async (body: string) => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const { loadRegisteredFeeds } = await import('@/app/lib/news/feeds');
    const feeds = (await loadRegisteredFeeds(db)).filter(
      f => f.sourceId === sourceId
    );
    expect(feeds).toHaveLength(1);
    await new RSSCrawler({
      robots: { assertAllowed: async () => undefined },
      fetchImpl: (async () => new Response(body)) as typeof fetch,
      lookup: async () => [{ address: '93.184.216.34' }],
      validators: { get: async () => null, set: vi.fn(), delete: vi.fn() },
    }).syncAll(feeds);
    const news = await db.securityNews.findMany({
      where: { sourceId },
      select: { title: true, publishedAt: true },
    });
    return Object.fromEntries(news.map(n => [n.title, n.publishedAt]));
  };

  it('reads an Atom feed with one bad date whole, and dates that entry by the last good read', async () => {
    expect(await run(ATOM)).toEqual({
      good: new Date('2026-12-20T09:00:00Z'),
      bad: LAST,
    });
  });

  it('takes the date of RSS 1.0 from dc:date', async () => {
    expect((await run(RSS1))['rdf']).toEqual(new Date('2026-12-21T09:00:00Z'));
  });
});

/**
 * A read in which some items did not save leaves the number of those that did: the screens tell a feed with one bad item
 * from a feed that gives nothing (readNewsFeeds). No network: fetch and DNS are injected.
 * @vitest-environment node
 */
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  parseString: vi.fn(),
  db: {
    securityNewsSource: { update: vi.fn() },
    securityNews: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('rss-parser', () => ({
  default: class {
    parseString = h.parseString;
  },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: h.db }));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const item = (id: string) => ({
  title: id,
  link: `https://x.example/${id}`,
  guid: id,
});
const sync = async (ids: string[]) => {
  h.parseString.mockResolvedValue({ items: ids.map(item) });
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  await new RSSCrawler({
    robots: { assertAllowed: async () => undefined },
    fetchImpl: (async () => new Response('<rss/>')) as typeof fetch,
    lookup: async () => [{ address: '93.184.216.34' }],
    validators: { get: async () => null, set: vi.fn(), delete: vi.fn() },
  }).syncAll([
    { url: 'https://www.cisa.gov/feed.xml', name: 'Example', sourceId: 's' },
  ]);
  return h.db.securityNewsSource.update.mock.calls[0]![0].data;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.securityNewsSource.update.mockResolvedValue({});
  h.db.securityNews.upsert.mockResolvedValue({});
  h.db.securityNews.findUnique.mockImplementation(async (query: unknown) => {
    if (JSON.stringify(query).includes('bad')) throw new Error('not saved');
    return null;
  });
});

it.each([
  [['a', 'bad', 'b'], 2],
  [['bad'], 0],
])('of %j it records %i', async (ids, count) => {
  const data = await sync(ids);
  expect(data).toMatchObject({
    lastFetchStatus: 'error',
    lastFetchError: 'partial',
    lastItemCount: count,
  });
  expect(data).not.toHaveProperty('lastSuccessAt');
});

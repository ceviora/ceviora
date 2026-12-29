/**
 * What date an item gets, and that one odd date does not make the read of the feed a partial one or stop it. No network:
 * fetch and DNS are injected.
 * @vitest-environment node
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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

const NOW = new Date('2026-12-24T12:00:00Z');
const sync = async (
  pubDate: string | undefined,
  lastSuccessAt: Date | null = null
) => {
  h.parseString.mockResolvedValue({
    items: [{ title: 'a', link: 'https://x.example/a', guid: 'a', pubDate }],
  });
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  await new RSSCrawler({
    robots: { assertAllowed: async () => undefined },
    fetchImpl: (async () => new Response('<rss/>')) as typeof fetch,
    lookup: async () => [{ address: '93.184.216.34' }],
    validators: { get: async () => null, set: vi.fn(), delete: vi.fn() },
  }).syncAll([
    {
      url: 'https://www.cisa.gov/feed.xml',
      name: 'Example',
      sourceId: 's',
      lastSuccessAt,
    },
  ]);
  return h.db.securityNewsSource.update.mock.calls[0]![0].data;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  h.db.securityNews.findUnique.mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

const LAST = new Date('2026-12-24T11:30:00Z');
const stored = () =>
  h.db.securityNews.upsert.mock.calls[0]![0].create.publishedAt;

it.each([
  ['Thu, 24 Dec 2026 09:00:00 GMT', new Date('2026-12-24T09:00:00Z')],
  ['Thu, 24 Dec 2026 09:00:00 JST', new Date('2026-12-24T09:00:00Z')],
  ['not a date', LAST],
  [undefined, LAST],
])('stores an item dated %s', async (pubDate, publishedAt) => {
  expect(await sync(pubDate, LAST)).toMatchObject({
    lastFetchStatus: 'ok',
    lastItemCount: 1,
  });
  expect(stored()).toEqual(publishedAt);
});

it.each(['not a date', undefined])(
  'keeps an item dated %s as undated on the first read',
  async pubDate => {
    await sync(pubDate, null);
    expect(stored()).toEqual(new Date(0));
  }
);

it('leaves a stored item as it is when the date does not parse', async () => {
  h.db.securityNews.findUnique.mockResolvedValue({
    id: 'n',
    title: 'a',
    publishedAt: NOW,
    updatedAt: new Date(0),
  });
  expect(await sync('not a date')).toMatchObject({ lastFetchStatus: 'ok' });
  expect(h.db.securityNews.update).not.toHaveBeenCalled();
});

/**
 * J0: nothing reads SecurityNews severity, tags, affectedProducts or metadata, so a new row is created without them.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    securityNews: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('rss-parser', () => ({ default: class {} }));
vi.mock('@/app/lib/prisma', () => ({ prisma: h.db }));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/lib/monitoring/metrics', () => ({
  crawlerExecutions: { inc: vi.fn() },
  itemsCrawled: { inc: vi.fn() },
  crawlerDuration: { observe: vi.fn() },
}));

const feed = {
  url: 'https://example.com/feed',
  name: 'Example',
  category: 'news',
  priority: 1,
  sourceId: 'src-1',
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.securityNews.findUnique.mockResolvedValue(null);
});

describe('RSS crawler: columns nothing reads', () => {
  it('creates a row with only the title, link, identity and date', async () => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const crawler = new RSSCrawler() as unknown as {
      processItem(i: unknown, f: unknown): Promise<string>;
    };
    const result = await crawler.processItem(
      {
        title: 'Critical severe breach',
        link: 'https://example.com/a',
        guid: 'g-1',
        pubDate: '2026-11-13T00:00:00Z',
        categories: ['Security', 'Cloud'],
      },
      feed
    );
    expect(result).toBe('stored');
    const data = h.db.securityNews.upsert.mock.calls[0]![0].create;
    for (const key of ['severity', 'tags', 'metadata', 'affectedProducts']) {
      expect(data).not.toHaveProperty(key);
    }
    expect(Object.keys(data).sort()).toEqual(
      ['externalId', 'publishedAt', 'sourceId', 'title', 'url'].sort()
    );
  });

  it('keeps the helpers that derived those values out of the class', async () => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const proto = RSSCrawler.prototype as unknown as Record<string, unknown>;
    expect(proto.extractSeverity).toBeUndefined();
    expect(proto.extractTags).toBeUndefined();
  });
});

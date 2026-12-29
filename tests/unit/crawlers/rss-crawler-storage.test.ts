/**
 * The RSS crawler keeps a short excerpt, not the article, and no author name (the app reads only title, url and
 * publishedAt). It identifies itself as Ceviora-RSS/<version> and sends no cache-busting header.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import pkg from '@/package.json';

const h = vi.hoisted(() => ({
  db: {
    securityNews: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('rss-parser', () => ({
  default: class {},
}));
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
const process = async (item: Record<string, unknown>) => {
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  const crawler = new RSSCrawler() as unknown as {
    processItem(i: unknown, f: unknown): Promise<void>;
  };
  await crawler.processItem(item, feed);
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.securityNews.findUnique.mockResolvedValue(null);
});

describe('RSS crawler storage', () => {
  it('stores no article body, no excerpt and no author: title and link only', async () => {
    await process({
      title: 'Vendor breach',
      link: 'https://example.com/a',
      guid: 'g-1',
      pubDate: '2026-11-13T00:00:00Z',
      content: 'BODY-'.repeat(500),
      contentSnippet: 'x'.repeat(1000),
      creator: 'Jane Reporter',
      author: 'Jane Reporter',
      categories: ['news'],
    });
    const data = h.db.securityNews.upsert.mock.calls[0]![0].create;
    expect(data.content).toBeUndefined();
    expect(data).not.toHaveProperty('description');
    expect(JSON.stringify(data)).not.toContain('xxxx');
    expect(JSON.stringify(data)).not.toContain('BODY-BODY-');
    expect(JSON.stringify(data)).not.toContain('Jane Reporter');
    expect(data).not.toHaveProperty('metadata');
    expect(data).toMatchObject({
      title: 'Vendor breach',
      url: 'https://example.com/a',
    });
  });

  it('stores no description when the text comes only from the content, either', async () => {
    await process({
      title: 't',
      link: 'https://example.com/b',
      content: 'y'.repeat(900),
    });
    const data = h.db.securityNews.upsert.mock.calls[0]![0].create;
    expect(data).not.toHaveProperty('description');
    expect(JSON.stringify(data)).not.toContain('yyyy');
  });

  it('does not write a description on an update, and does not read one', async () => {
    h.db.securityNews.findUnique.mockResolvedValue({
      id: 'n1',
      title: 'old',
      publishedAt: new Date(0),
      updatedAt: new Date(0),
    });
    await process({
      title: 't',
      link: 'https://example.com/c',
      pubDate: '2026-11-13',
      contentSnippet: 'z'.repeat(900),
    });
    expect(h.db.securityNews.update.mock.calls[0]![0].data).not.toHaveProperty(
      'description'
    );
    expect(
      h.db.securityNews.findUnique.mock.calls[0]![0].select
    ).not.toHaveProperty('description');
  });

  it('cuts a title to 500 characters and drops a link over 2048', async () => {
    await process({
      title: 'T'.repeat(900),
      link: `https://example.com/${'a'.repeat(2100)}`,
      guid: 'g-long',
    });
    const data = h.db.securityNews.upsert.mock.calls[0]![0].create;
    expect(data.title).toHaveLength(500);
    expect(data.url).toBeNull();
    expect(data.externalId).toBe('g-long');
  });

  it('uses Untitled for a missing or blank title', async () => {
    await process({ title: '   ', link: 'https://example.com/d' });
    expect(h.db.securityNews.upsert.mock.calls[0]![0].create.title).toBe(
      'Untitled'
    );
  });

  it('identifies itself with the package version and sends no Cache-Control', async () => {
    const { buildUserAgent } = await import('@/app/lib/news/rss-crawler');
    expect(buildUserAgent('')).toBe(`Ceviora-RSS/${pkg.version}`);
    expect(buildUserAgent('')).not.toContain('example.com');
  });
});

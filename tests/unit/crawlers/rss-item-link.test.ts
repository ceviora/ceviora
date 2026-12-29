/**
 * The item link of a feed is stored only when it is an absolute http(s) URL (it is shown as a link later).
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

const storedUrl = async (link: unknown): Promise<unknown> => {
  h.db.securityNews.upsert.mockClear();
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  const crawler = new RSSCrawler() as unknown as {
    processItem(i: unknown, f: unknown): Promise<void>;
  };
  await crawler.processItem(
    {
      title: 'Vendor breach',
      link,
      guid: 'g-1',
      pubDate: '2026-11-13T00:00:00Z',
    },
    feed
  );
  return h.db.securityNews.upsert.mock.calls[0]![0].create.url;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.securityNews.findUnique.mockResolvedValue(null);
});

describe('RSS item link', () => {
  it.each(['https://example.com/a', 'http://example.com/a'])(
    'keeps an absolute http(s) link: %s',
    async link => {
      expect(await storedUrl(link)).toBe(link);
    }
  );

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(document.cookie)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/a',
    '/relative/path',
    'relative/path',
    '//evil.example/a',
    '',
    'not a url',
  ])('stores null for %j', async link => {
    expect(await storedUrl(link)).toBeNull();
  });

  it.each([
    ['\thttps://example.com/a\n', 'https://example.com/a'],
    ['  http://example.com/a  ', 'http://example.com/a'],
    ['https:example.com', 'https://example.com/'],
    ['https:\\\\evil.example\\a', 'https://evil.example/a'],
    ['https://example.com/a\nb', 'https://example.com/ab'],
    ['HTTPS://EXAMPLE.com/A b', 'https://example.com/A%20b'],
  ])('stores the normalised absolute URL: %j', async (link, expected) => {
    expect(await storedUrl(link)).toBe(expected);
  });

  it('drops a link whose normalised href is over 2048 characters', async () => {
    expect(
      await storedUrl(`https://example.com/${'a'.repeat(2100)}`)
    ).toBeNull();
  });

  it('stores null for a non-string link', async () => {
    expect(await storedUrl(undefined)).toBeNull();
    expect(await storedUrl({ href: 'https://example.com' })).toBeNull();
  });
});

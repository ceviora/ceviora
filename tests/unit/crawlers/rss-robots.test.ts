/**
 * The robots.txt check inside the RSS crawler (U-3): it runs before the feed request and before every redirect hop, a
 * refusal is a closed code on the feed's row (`robots-disallowed` / `robots-unavailable`), and it is not retried.
 * No network: fetch, DNS and Redis are injected.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  parseString: vi.fn(),
  redis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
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
vi.mock('@/app/lib/monitoring/metrics', () => ({
  crawlerExecutions: { inc: vi.fn() },
  itemsCrawled: { inc: vi.fn() },
  crawlerDuration: { observe: vi.fn() },
}));
vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: () => h.redis,
}));

const FEED = {
  url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml',
  name: 'CISA',
  category: 'alert',
  priority: 1,
  sourceId: 'src-1',
};
const publicLookup = async () => [{ address: '93.184.216.34' }];
const noValidators = {
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn(),
  delete: vi.fn(),
};

type Routes = Record<string, () => Response>;
/** A fetch that answers by URL and records the order of the requests. */
function routedFetch(routes: Routes) {
  return vi.fn(async (input: string) => {
    const route = routes[input];
    if (!route) throw new Error(`unexpected request: ${input}`);
    return route();
  });
}
const urls = (fetchImpl: ReturnType<typeof routedFetch>) =>
  fetchImpl.mock.calls.map(call => call[0]);
const robotsTxt =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status });
const feedXml = () => new Response('<rss/>', { status: 200 });

async function makeCrawler(fetchImpl: ReturnType<typeof routedFetch>) {
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  const { RobotsChecker } = await import('@/app/lib/news/robots-gate');
  const store = new Map<string, never>();
  const crawler = new RSSCrawler({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    lookup: publicLookup,
    validators: noValidators,
    robots: new RobotsChecker({
      userAgent: 'Ceviora-RSS/1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookup: publicLookup,
      store: {
        get: async host => store.get(host) ?? null,
        set: async (host, policy) => void store.set(host, policy as never),
      },
    }),
  });
  (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
    undefined;
  return crawler;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.parseString.mockResolvedValue({ items: [] });
  noValidators.get.mockResolvedValue(null);
});

describe('robots.txt in front of the feed request', () => {
  it('asks robots.txt first, then fetches the feed when it is allowed', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt(
        'User-agent: *\nDisallow: /private'
      ),
      [FEED.url]: feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    expect(urls(fetchImpl)).toEqual([
      'https://www.cisa.gov/robots.txt',
      FEED.url,
    ]);
  });

  it('does not request the feed when robots.txt disallows it, and does not retry', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt(
        'User-agent: Ceviora-RSS\nDisallow: /cybersecurity-advisories/'
      ),
      [FEED.url]: feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'robots-disallowed',
      retryable: false,
    });
    expect(urls(fetchImpl)).toEqual(['https://www.cisa.gov/robots.txt']);
    expect(h.parseString).not.toHaveBeenCalled();
  });

  it('does not request the feed when robots.txt cannot be read (5xx)', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt('', 503),
      [FEED.url]: feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'robots-unavailable',
    });
    expect(urls(fetchImpl)).toEqual(['https://www.cisa.gov/robots.txt']);
  });

  it('fetches the feed when robots.txt is a 404', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt('not found', 404),
      [FEED.url]: feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).resolves.toMatchObject({
      processed: 0,
    });
    expect(urls(fetchImpl)).toEqual([
      'https://www.cisa.gov/robots.txt',
      FEED.url,
    ]);
  });

  it('checks the host of each redirect hop and stops before a disallowed one', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt('User-agent: *\nDisallow:'),
      [FEED.url]: () =>
        new Response(null, {
          status: 301,
          headers: { location: 'https://www.schneier.com/feed/atom/' },
        }),
      'https://www.schneier.com/robots.txt': robotsTxt(
        'User-agent: *\nDisallow: /feed'
      ),
      'https://www.schneier.com/feed/atom/': feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'robots-disallowed',
    });
    expect(urls(fetchImpl)).toEqual([
      'https://www.cisa.gov/robots.txt',
      FEED.url,
      'https://www.schneier.com/robots.txt',
    ]);
  });

  it('a redirect out of the allowlist is refused before any request to it (SSRF)', async () => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt('User-agent: *\nDisallow:'),
      [FEED.url]: () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        }),
    });
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      name: 'UnsafeOutboundUrlError',
    });
    expect(urls(fetchImpl)).toEqual([
      'https://www.cisa.gov/robots.txt',
      FEED.url,
    ]);
  });
});

describe('what the feed row records', () => {
  it.each([
    ['robots-disallowed', 'User-agent: *\nDisallow: /', 200],
    ['robots-unavailable', '', 500],
  ])('%s', async (expected, body, status) => {
    const fetchImpl = routedFetch({
      'https://www.cisa.gov/robots.txt': robotsTxt(body, status),
      [FEED.url]: feedXml,
    });
    const crawler = await makeCrawler(fetchImpl);
    const result = await crawler.syncAll([FEED]);

    expect(result.errors).toBe(1);
    expect(result.feeds[0]).toMatchObject({ name: 'CISA', error: expected });
    expect(h.db.securityNewsSource.update).toHaveBeenCalledWith({
      where: { id: 'src-1' },
      data: expect.objectContaining({
        lastFetchStatus: 'error',
        lastFetchError: expected,
      }),
    });
  });

  it('both codes fit the column and the closed vocabulary', async () => {
    const { FetchErrorCodeSchema } =
      await import('@/app/lib/news/fetch-result');
    for (const value of ['robots-disallowed', 'robots-unavailable'])
      expect(FetchErrorCodeSchema.safeParse(value).success).toBe(true);
  });
});

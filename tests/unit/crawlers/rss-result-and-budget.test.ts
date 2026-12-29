/**
 * What the RSS crawler leaves in a feed's source row (status, a closed error code, never a host / address / message),
 * the news URL check at fetch time, and the run-time invariant: MAX_NEWS_FEEDS x the worst time of one feed is under
 * the 30 minute RSS tick. No network: fetch and DNS are injected.
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  parseString: vi.fn(),
  update: vi.fn(),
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
  createRedisClient: () => ({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
  }),
}));

const FEED = {
  url: 'https://www.cisa.gov/feed.xml',
  name: 'Example',
  sourceId: 'src-1',
};
// robots.txt has its own tests (tests/unit/news/robots-gate.test.ts); here every request is allowed
const allowAllRobots = { assertAllowed: async () => undefined };
const publicLookup = async () => [{ address: '93.184.216.34' }];
const xml = (
  body = '<rss/>',
  headers: Record<string, string> = {},
  status = 200
) => new Response(body === '' ? null : body, { status, headers });
const redirect = (location: string) => xml('', { location }, 302);
const noValidators = {
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn(),
  delete: vi.fn(),
};

async function crawlerFor(fetchImpl: ReturnType<typeof vi.fn>) {
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  const crawler = new RSSCrawler({
    robots: allowAllRobots,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    lookup: publicLookup,
    validators: noValidators,
  });
  (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
    undefined;
  return crawler;
}

const written = () =>
  h.db.securityNewsSource.update.mock.calls.map(
    c => c[0] as { where: { id: string }; data: Record<string, unknown> }
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.parseString.mockResolvedValue({ items: [] });
  h.db.securityNews.findUnique.mockResolvedValue(null);
  h.db.securityNews.upsert.mockResolvedValue({});
  h.db.securityNewsSource.update.mockResolvedValue({});
});
afterEach(() => vi.useRealTimers());

describe('the run-time invariant', () => {
  it('keeps the limit x the worst time of a feed under the 30 minute tick', async () => {
    const crawler = await import('@/app/lib/news/rss-crawler');
    const { MAX_NEWS_FEEDS } = await import('@/app/lib/news/feed-url');
    expect(MAX_NEWS_FEEDS).toBe(30);
    expect(crawler.FEED_WORST_CASE_MS).toBe(
      crawler.FEED_NETWORK_BUDGET_MS +
        crawler.FEED_PROCESSING_ALLOWANCE_MS +
        crawler.FEED_GAP_MS
    );
    expect(crawler.WORST_CASE_RUN_MS).toBe(
      MAX_NEWS_FEEDS * crawler.FEED_WORST_CASE_MS
    );
    expect(crawler.WORST_CASE_RUN_MS).toBeLessThan(crawler.RSS_TICK_MS);
    // one attempt cannot outlast the budget of the feed
    expect(crawler.FETCH_TIMEOUT_MS).toBeLessThanOrEqual(
      crawler.FEED_NETWORK_BUDGET_MS
    );
  });

  it('cuts a feed that never answers at the network budget, with the timeout code', async () => {
    vi.useFakeTimers();
    const { FEED_NETWORK_BUDGET_MS } =
      await import('@/app/lib/news/rss-crawler');
    const fetchImpl = vi.fn().mockImplementation(() => new Promise(() => {}));
    const crawler = await crawlerFor(fetchImpl);
    const settled = expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'timeout',
    });
    await vi.advanceTimersByTimeAsync(FEED_NETWORK_BUDGET_MS + 1);
    await settled;
    // a timeout is not retried: it would cost the same again
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('the network phase of one feed', () => {
  it('ends after one attempt when the request times out (a timeout is not retried)', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const crawler = await crawlerFor(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await crawler.syncAll([FEED]);
    expect(written()[0]!.data['lastFetchError']).toBe('timeout');
  });

  it('stops retrying once the budget is spent and ends with the last error', async () => {
    vi.useFakeTimers();
    const { RSSCrawler, FEED_NETWORK_BUDGET_MS } =
      await import('@/app/lib/news/rss-crawler');
    const fetchImpl = vi.fn().mockImplementation(async () => xml('', {}, 500));
    const crawler = new RSSCrawler({
      robots: allowAllRobots,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookup: publicLookup,
      validators: noValidators,
    });
    // pauses of 30 s and then the 10 s that are left: the budget is gone before a third attempt
    (crawler as unknown as { retryDelay: number }).retryDelay = 30_000;
    const settled = expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'http-status:500',
    });
    await vi.advanceTimersByTimeAsync(FEED_NETWORK_BUDGET_MS + 1000);
    await settled;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('ignores the items past the per-feed limit, with a warning', async () => {
    const { MAX_ITEMS_PER_FEED } = await import('@/app/lib/news/rss-crawler');
    h.parseString.mockResolvedValue({
      items: Array.from({ length: MAX_ITEMS_PER_FEED + 50 }, (_, i) => ({
        title: `t${i}`,
        guid: `g${i}`,
      })),
    });
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    const result = await crawler.syncFeed(FEED);
    expect(result.processed).toBe(MAX_ITEMS_PER_FEED);
    expect(h.db.securityNews.upsert).toHaveBeenCalledTimes(MAX_ITEMS_PER_FEED);
  });
});

describe('the result written to the source row', () => {
  it('records ok with the time, the success time and the item count', async () => {
    h.parseString.mockResolvedValue({
      items: [
        { title: 'a', link: 'https://x.example/a', guid: 'g-a' },
        { title: 'b', link: 'https://x.example/b', guid: 'g-b' },
      ],
    });
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    await crawler.syncAll([FEED]);
    const [call] = written();
    expect(call!.where).toEqual({ id: 'src-1' });
    expect(call!.data).toMatchObject({
      lastFetchStatus: 'ok',
      lastFetchError: null,
      lastItemCount: 2,
    });
    expect(call!.data['lastFetchedAt']).toBeInstanceOf(Date);
    expect(call!.data['lastSuccessAt']).toBeInstanceOf(Date);
  });

  it('records not_modified as a success that leaves the item count alone', async () => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const crawler = new RSSCrawler({
      robots: allowAllRobots,
      fetchImpl: vi.fn().mockResolvedValue(xml('', {}, 304)) as never,
      lookup: publicLookup,
      validators: {
        get: vi.fn().mockResolvedValue({ etag: '"v1"' }),
        set: vi.fn(),
        delete: vi.fn(),
      },
    });
    (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
      undefined;
    await crawler.syncAll([FEED]);
    const [call] = written();
    expect(call!.data).toMatchObject({
      lastFetchStatus: 'not_modified',
      lastFetchError: null,
    });
    expect(call!.data['lastSuccessAt']).toBeInstanceOf(Date);
    expect(call!.data).not.toHaveProperty('lastItemCount');
  });

  it('records an HTTP failure as a code, and leaves the success time alone', async () => {
    const crawler = await crawlerFor(
      vi.fn().mockResolvedValue(xml('', {}, 404))
    );
    const result = await crawler.syncAll([FEED]);
    const [call] = written();
    expect(call!.data).toMatchObject({
      lastFetchStatus: 'error',
      lastFetchError: 'http-status:404',
    });
    expect(call!.data).not.toHaveProperty('lastSuccessAt');
    expect(result.feeds[0]!.error).toBe('http-status:404');
  });

  it('records a partial failure (an item did not save) as an error with the partial code', async () => {
    h.parseString.mockResolvedValue({
      items: [{ title: 'a', link: 'https://x.example/a', guid: 'g-a' }],
    });
    h.db.securityNews.findUnique.mockRejectedValue(new Error('db down'));
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    await crawler.syncAll([FEED]);
    expect(written()[0]!.data).toMatchObject({
      lastFetchStatus: 'error',
      lastFetchError: 'partial',
    });
  });

  it('writes nothing for a feed without a source', async () => {
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    await crawler.syncAll([{ url: FEED.url, name: 'No source' }]);
    expect(h.db.securityNewsSource.update).not.toHaveBeenCalled();
  });

  it('does not fail the run when the result cannot be written', async () => {
    h.db.securityNewsSource.update.mockRejectedValue(new Error('db down'));
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    await expect(crawler.syncAll([FEED])).resolves.toMatchObject({ errors: 0 });
  });

  it('stores only values the closed vocabulary allows, and no host, address or message', async () => {
    const { FetchErrorCodeSchema, FetchStatusSchema } =
      await import('@/app/lib/news/fetch-result');
    const cases: Array<[string, () => Response | Promise<Response>]> = [
      ['off the allowlist', () => redirect('https://evil.example.com/x')],
      ['metadata', () => redirect('https://169.254.169.254/x')],
      ['http', () => redirect('http://www.cisa.gov/x')],
      ['500', () => xml('', {}, 500)],
      ['dtd', () => xml('<!DOCTYPE x [<!ENTITY a "b">]><rss/>')],
    ];
    for (const [, make] of cases) {
      h.db.securityNewsSource.update.mockClear();
      const fetchImpl = vi.fn().mockImplementation(async () => make());
      const crawler = await crawlerFor(fetchImpl);
      (crawler as unknown as { retryDelay: number }).retryDelay = 0;
      const result = await crawler.syncAll([FEED]);
      const data = written()[0]!.data;
      expect(FetchStatusSchema.safeParse(data['lastFetchStatus']).success).toBe(
        true
      );
      expect(
        FetchErrorCodeSchema.safeParse(data['lastFetchError']).success
      ).toBe(true);
      const text = JSON.stringify([data, result]);
      for (const secret of ['evil.example', '169.254', 'cisa.gov', 'ENTITY'])
        expect(text).not.toContain(secret);
    }
  });

  it('uses the url-not-allowed code for a redirect off the allowlist', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirect('https://evilcisa.gov/x'));
    const crawler = await crawlerFor(fetchImpl);
    await crawler.syncAll([FEED]);
    expect(written()[0]!.data['lastFetchError']).toBe(
      'url-not-allowed:host-not-allowed'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('the URL is checked again at fetch time', () => {
  it.each([
    ['off the allowlist', 'https://example.com/feed.xml'],
    ['a port', 'https://www.cisa.gov:8443/feed.xml'],
    ['http', 'http://www.cisa.gov/feed.xml'],
    ['userinfo', 'https://u:p@www.cisa.gov/feed.xml'],
    ['the metadata address', 'https://169.254.169.254/latest'],
    ['an IPv4-mapped literal', 'https://[::ffff:127.0.0.1]/feed.xml'],
    ['a look-alike host', 'https://evilcisa.gov/feed.xml'],
    ['a trailing dot', 'https://www.cisa.gov./feed.xml'],
  ])(
    'refuses a stored URL with %s: no request, an error result',
    async (_n, url) => {
      const fetchImpl = vi.fn();
      const crawler = await crawlerFor(fetchImpl);
      await crawler.syncAll([{ ...FEED, url }]);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(written()[0]!.data).toMatchObject({ lastFetchStatus: 'error' });
      expect(String(written()[0]!.data['lastFetchError'])).toMatch(
        /^url-not-allowed:/
      );
    }
  );
});

describe('items go to their own source', () => {
  it('upserts on (sourceId, externalId) and drops an item with no guid and no link', async () => {
    h.parseString.mockResolvedValue({
      items: [
        { title: 'with guid', link: 'https://x.example/a', guid: 'g-1' },
        { title: 'link only', link: 'https://x.example/b' },
        { title: 'no identity' },
      ],
    });
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    const result = await crawler.syncFeed(FEED);
    expect(result).toEqual({ processed: 2, failed: 0 });
    const keys = h.db.securityNews.upsert.mock.calls.map(c => c[0].where);
    expect(keys).toEqual([
      { sourceId_externalId: { sourceId: 'src-1', externalId: 'g-1' } },
      {
        sourceId_externalId: {
          sourceId: 'src-1',
          externalId: 'https://x.example/b',
        },
      },
    ]);
  });

  it('looks the item up in its own source only (the same guid elsewhere is another row)', async () => {
    h.parseString.mockResolvedValue({
      items: [{ title: 'a', link: 'https://x.example/a', guid: 'shared' }],
    });
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    await crawler.syncFeed({ ...FEED, sourceId: 'src-2' });
    expect(h.db.securityNews.findUnique.mock.calls[0]![0].where).toEqual({
      sourceId_externalId: { sourceId: 'src-2', externalId: 'shared' },
    });
    expect(h.db.securityNews.upsert.mock.calls[0]![0].create.sourceId).toBe(
      'src-2'
    );
  });

  it('never creates a source: a feed without one fails its items', async () => {
    h.parseString.mockResolvedValue({
      items: [{ title: 'a', link: 'https://x.example/a', guid: 'g' }],
    });
    const crawler = await crawlerFor(vi.fn().mockResolvedValue(xml()));
    const result = await crawler.syncFeed({ url: FEED.url, name: 'x' });
    expect(result).toEqual({ processed: 0, failed: 1 });
    expect(h.db.securityNews.upsert).not.toHaveBeenCalled();
  });
});

describe('classifyFetchError', () => {
  it('maps errors to closed codes', async () => {
    const { classifyFetchError, FeedFetchError } =
      await import('@/app/lib/news/fetch-result');
    const { UnsafeOutboundUrlError } =
      await import('@/lib/security/outbound-url');
    expect(classifyFetchError(new FeedFetchError('x', false, 'dtd'))).toBe(
      'dtd'
    );
    expect(classifyFetchError(new UnsafeOutboundUrlError('dns-failure'))).toBe(
      'dns-failure'
    );
    expect(classifyFetchError(new UnsafeOutboundUrlError('scheme'))).toBe(
      'url-not-allowed:scheme'
    );
    expect(
      classifyFetchError(
        Object.assign(new Error('x'), { name: 'TimeoutError' })
      )
    ).toBe('timeout');
    expect(classifyFetchError(new TypeError('fetch failed'))).toBe('network');
    expect(classifyFetchError(new Error('secret.host.example'))).toBe(
      'unknown'
    );
    expect(classifyFetchError('string')).toBe('unknown');
  });
});

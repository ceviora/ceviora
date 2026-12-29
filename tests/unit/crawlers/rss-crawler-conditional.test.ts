/**
 * RSS conditional fetch: ETag / Last-Modified kept per feed, 304 means no parse, Redis failure means an
 * unconditional fetch, the User-Agent carries the contact URL only when it is a valid https URL, and the fetch keeps
 * redirect (3, public https only) and size (5 MB) limits. No network: fetch and DNS are injected.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import pkg from '@/package.json';

const h = vi.hoisted(() => ({
  parseString: vi.fn(),
  warn: vi.fn(),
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
  logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() },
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
  url: 'https://feeds.cisa.gov/rss.xml',
  name: 'Example',
  category: 'news',
  priority: 1,
  sourceId: 'src-1',
};
// robots.txt has its own tests (tests/unit/news/robots-gate.test.ts); here every request is allowed
const allowAllRobots = { assertAllowed: async () => undefined };
const publicLookup = async () => [{ address: '93.184.216.34' }];

function xmlResponse(
  body = '<rss/>',
  headers: Record<string, string> = {},
  status = 200
): Response {
  return new Response(body === '' ? null : body, { status, headers });
}

async function makeCrawler(
  fetchImpl: ReturnType<typeof vi.fn>,
  validators?: {
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
  }
) {
  const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
  return new RSSCrawler({
    robots: allowAllRobots,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    lookup: publicLookup,
    validators,
  });
}

const sentHeaders = (fetchImpl: ReturnType<typeof vi.fn>, call = 0) =>
  (fetchImpl.mock.calls[call]![1] as RequestInit).headers as Record<
    string,
    string
  >;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('CEVIORA_CONTACT_URL', '');
  h.parseString.mockResolvedValue({ items: [] });
  h.redis.get.mockResolvedValue(null);
  h.redis.set.mockResolvedValue('OK');
  h.redis.del.mockResolvedValue(1);
});

describe('conditional fetch', () => {
  it('sends the stored ETag / Last-Modified and does not parse on 304', async () => {
    const store = {
      get: vi.fn().mockResolvedValue({
        etag: '"abc"',
        lastModified: 'Tue, 10 Nov 2026 00:00:00 GMT',
      }),
      set: vi.fn(),
    };
    const fetchImpl = vi.fn().mockResolvedValue(xmlResponse('', {}, 304));
    const crawler = await makeCrawler(fetchImpl, store);

    const result = await crawler.syncFeed(FEED);

    expect(result).toEqual({ processed: 0, notModified: true });
    const headers = sentHeaders(fetchImpl);
    expect(headers['If-None-Match']).toBe('"abc"');
    expect(headers['If-Modified-Since']).toBe('Tue, 10 Nov 2026 00:00:00 GMT');
    expect(h.parseString).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('sends no condition the first time, then stores the validators after a 200', async () => {
    const store = { get: vi.fn().mockResolvedValue(null), set: vi.fn() };
    const fetchImpl = vi.fn().mockResolvedValue(
      xmlResponse('<rss/>', {
        etag: '"v1"',
        'last-modified': 'Wed, 11 Nov 2026 00:00:00 GMT',
      })
    );
    const crawler = await makeCrawler(fetchImpl, store);

    await crawler.syncFeed(FEED);

    const headers = sentHeaders(fetchImpl);
    expect(headers['If-None-Match']).toBeUndefined();
    expect(headers['If-Modified-Since']).toBeUndefined();
    expect(h.parseString).toHaveBeenCalledWith('<rss/>');
    expect(store.set).toHaveBeenCalledWith(FEED.url, {
      etag: '"v1"',
      lastModified: 'Wed, 11 Nov 2026 00:00:00 GMT',
    });
  });

  it('does not store the validators when processing the feed throws', async () => {
    const store = { get: vi.fn().mockResolvedValue(null), set: vi.fn() };
    h.parseString.mockRejectedValue(new Error('bad xml'));
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('x', { etag: '"v2"' }));
    const crawler = await makeCrawler(fetchImpl, store);
    (crawler as unknown as { retryDelay: number }).retryDelay = 0;

    // the parser's own message is not passed on (it can quote the feed)
    await expect(crawler.syncFeed(FEED)).rejects.toMatchObject({
      code: 'parse',
    });
    expect(store.set).not.toHaveBeenCalled();
  });
});

describe('validators are saved only when every item was stored (CRO-1)', () => {
  it('does not call store.set when an item fails to save (a later 304 would skip it)', async () => {
    const store = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      delete: vi.fn(),
    };
    h.parseString.mockResolvedValue({
      items: [{ title: 't', link: 'https://example.com/a', guid: 'g-1' }],
    });
    h.db.securityNews.findUnique.mockRejectedValue(new Error('db down'));
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(xmlResponse('<rss/>', { etag: '"v1"' }));
    const crawler = await makeCrawler(fetchImpl, store);

    await crawler.syncFeed(FEED);

    expect(h.db.securityNews.findUnique).toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('saves them when every item was stored', async () => {
    const store = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      delete: vi.fn(),
    };
    h.parseString.mockResolvedValue({
      items: [{ title: 't', link: 'https://example.com/a', guid: 'g-1' }],
    });
    h.db.securityNews.findUnique.mockResolvedValue(null);
    h.db.securityNews.upsert.mockResolvedValue({});
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(xmlResponse('<rss/>', { etag: '"v1"' }));
    const crawler = await makeCrawler(fetchImpl, store);

    await expect(crawler.syncFeed(FEED)).resolves.toEqual({
      processed: 1,
      failed: 0,
    });
    expect(store.set).toHaveBeenCalledWith(FEED.url, { etag: '"v1"' });
  });
});

describe('a partial failure (CRO-6 / CRO-7)', () => {
  const twoItems = {
    items: [
      { title: 'a', link: 'https://example.com/a', guid: 'g-a' },
      { title: 'b', link: 'https://example.com/b', guid: 'g-b' },
    ],
  };
  const setup = async () => {
    const store = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      delete: vi.fn(),
    };
    h.parseString.mockResolvedValue(twoItems);
    h.db.securityNews.findUnique
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('db down'));
    h.db.securityNews.upsert.mockResolvedValue({});
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('<rss/>', { etag: '"v1"' }));
    return { store, crawler: await makeCrawler(fetchImpl, store) };
  };

  it('keeps the first item, reports the second as failed, and saves / deletes no validators', async () => {
    const { store, crawler } = await setup();
    const result = await crawler.syncFeed(FEED);
    expect(result).toEqual({ processed: 1, failed: 1 });
    expect(h.db.securityNews.upsert).toHaveBeenCalledTimes(1);
    expect(store.set).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it('puts the failed count in the syncAll result and in the error metric', async () => {
    const { itemsCrawled } = await import('@/app/lib/monitoring/metrics');
    const { crawlerExecutions } = await import('@/app/lib/monitoring/metrics');
    const { crawler } = await setup();
    (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
      undefined;
    const result = await crawler.syncAll([FEED]);
    expect(result.feeds).toEqual([{ name: 'Example', items: 1, failed: 1 }]);
    expect(result.errors).toBe(1);
    expect(itemsCrawled.inc).toHaveBeenCalledWith(
      { source: 'rss', status: 'success' },
      1
    );
    expect(itemsCrawled.inc).toHaveBeenCalledWith(
      { source: 'rss', status: 'error' },
      1
    );
    expect(crawlerExecutions.inc).toHaveBeenCalledWith({
      source: 'rss',
      status: 'partial',
    });
  });

  it('adds no failed field and no error count when every item was stored', async () => {
    const { itemsCrawled } = await import('@/app/lib/monitoring/metrics');
    const store = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      delete: vi.fn(),
    };
    h.parseString.mockResolvedValue(twoItems);
    h.db.securityNews.findUnique.mockResolvedValue(null);
    h.db.securityNews.upsert.mockResolvedValue({});
    const crawler = await makeCrawler(
      vi
        .fn()
        .mockImplementation(async () =>
          xmlResponse('<rss/>', { etag: '"v1"' })
        ),
      store
    );
    (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
      undefined;
    const result = await crawler.syncAll([FEED]);
    expect(result.feeds).toEqual([{ name: 'Example', items: 2 }]);
    expect(result.errors).toBe(0);
    expect(itemsCrawled.inc).not.toHaveBeenCalledWith(
      { source: 'rss', status: 'error' },
      expect.anything()
    );
  });
});

describe('Redis validator store (fail-open)', () => {
  it('fetches unconditionally when Redis rejects, and still parses', async () => {
    h.redis.get.mockRejectedValue(new Error('ECONNREFUSED'));
    h.redis.set.mockRejectedValue(new Error('ECONNREFUSED'));
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(xmlResponse('<rss/>', { etag: '"v1"' }));
    const crawler = await makeCrawler(fetchImpl);

    await expect(crawler.syncFeed(FEED)).resolves.toEqual({
      processed: 0,
      failed: 0,
    });

    expect(sentHeaders(fetchImpl)['If-None-Match']).toBeUndefined();
    expect(h.parseString).toHaveBeenCalledTimes(1);
  });

  it('ignores a stored value that is not valid (header injection / garbage)', async () => {
    h.redis.get.mockResolvedValue(JSON.stringify({ etag: 'a\r\nX-Evil: 1' }));
    const fetchImpl = vi.fn().mockImplementation(async () => xmlResponse());
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    expect(sentHeaders(fetchImpl)['If-None-Match']).toBeUndefined();

    h.redis.get.mockResolvedValue('not json');
    await crawler.syncFeed(FEED);
    expect(sentHeaders(fetchImpl, 1)['If-None-Match']).toBeUndefined();
  });

  it('keeps the validators in Redis with a TTL under a hashed key', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(xmlResponse('<rss/>', { etag: '"v1"' }));
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    const [key, value, ex, ttl] = h.redis.set.mock.calls[0]!;
    expect(key).toMatch(/^rss:validators:[0-9a-f]{64}$/);
    expect(JSON.parse(value)).toEqual({ etag: '"v1"' });
    expect(ex).toBe('EX');
    expect(ttl).toBeGreaterThan(0);
  });

  it('stores nothing and drops the old value when a 200 carries neither header (CRO-5)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(xmlResponse());
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.redis.del).toHaveBeenCalledTimes(1);
    expect(h.redis.del.mock.calls[0]![0]).toMatch(/^rss:validators:/);
  });
});

describe('User-Agent', () => {
  it('adds the contact URL when it is a valid https URL', async () => {
    vi.stubEnv('CEVIORA_CONTACT_URL', 'https://ceviora.example/bot');
    const fetchImpl = vi.fn().mockResolvedValue(xmlResponse());
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    expect(sentHeaders(fetchImpl)['User-Agent']).toBe(
      `Ceviora-RSS/${pkg.version} (+https://ceviora.example/bot)`
    );
  });

  it('is the bare form when the variable is unset or empty', async () => {
    const { buildUserAgent } = await import('@/app/lib/news/rss-crawler');
    expect(buildUserAgent(undefined)).toBe(`Ceviora-RSS/${pkg.version}`);
    expect(buildUserAgent('  ')).toBe(`Ceviora-RSS/${pkg.version}`);
    expect(h.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['http scheme', 'http://ceviora.example/bot'],
    ['not a URL', 'ceviora'],
    ['credentials', 'https://u:p@ceviora.example/'],
    ['whitespace', 'https://ceviora.example/a b'],
    ['parenthesis', 'https://ceviora.example/a)b'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['too long', `https://ceviora.example/${'a'.repeat(300)}`],
  ])(
    'ignores an invalid value (%s), warns, and does not log the value',
    async (_n, value) => {
      const { buildUserAgent } = await import('@/app/lib/news/rss-crawler');
      expect(buildUserAgent(value)).toBe(`Ceviora-RSS/${pkg.version}`);
      expect(h.warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain(value);
    }
  );
});

describe('response handling', () => {
  it('treats a 304 to an unconditional request as an error, not as unchanged (SEC-2)', async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('', {}, 304));
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      '304 to an unconditional'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.parseString).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 410])('does not retry a %i', async status => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('', {}, status));
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      `Status code ${status}`
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([429, 503])('stops at a %i and logs Retry-After', async status => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () =>
        xmlResponse('', { 'retry-after': '120' }, status)
      );
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      `Status code ${status}`
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledWith(
      expect.stringContaining('back off'),
      expect.objectContaining({ status, retryAfter: '120' })
    );
  });

  it.each([408, 500, 502])('retries a %i', async status => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('', {}, status));
    const crawler = await makeCrawler(fetchImpl);
    (crawler as unknown as { retryDelay: number }).retryDelay = 0;
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      `Status code ${status}`
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries a failed DNS lookup but not a refused destination', async () => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const fetchImpl = vi.fn();
    const lookup = vi.fn().mockRejectedValue(new Error('ENOTFOUND'));
    const crawler = new RSSCrawler({
      robots: allowAllRobots,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookup,
    });
    (crawler as unknown as { retryDelay: number }).retryDelay = 0;
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      'Destination not allowed'
    );
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('decodes the body with the declared charset and falls back to UTF-8', async () => {
    const latin1 = new Response(Buffer.from([0x63, 0x61, 0x66, 0xe9]), {
      headers: { 'content-type': 'application/rss+xml; charset=ISO-8859-1' },
    });
    const crawler = await makeCrawler(vi.fn().mockResolvedValue(latin1));
    await crawler.syncFeed(FEED);
    expect(h.parseString).toHaveBeenLastCalledWith('caf\u00e9');

    const unknown = new Response('caf\u00e9', {
      headers: { 'content-type': 'text/xml; charset=x-nonexistent' },
    });
    await (
      await makeCrawler(vi.fn().mockResolvedValue(unknown))
    ).syncFeed(FEED);
    expect(h.parseString).toHaveBeenLastCalledWith('caf\u00e9');
  });

  it.each([
    ['DOCTYPE', '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "b">]><rss/>'],
    ['ENTITY only', '<rss><!ENTITY x SYSTEM "file:///etc/passwd"></rss>'],
    ['lower case, spaced', '<! doctype rss><rss/>'],
  ])(
    'refuses a feed with a DTD (%s) before parsing, without retry (XXE)',
    async (_n, xml) => {
      const fetchImpl = vi
        .fn()
        .mockImplementation(async () => xmlResponse(xml));
      const crawler = await makeCrawler(fetchImpl);
      await expect(crawler.syncFeed(FEED)).rejects.toThrow('DTD');
      expect(h.parseString).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it('sends no Cache-Control (and no cache-busting header)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(xmlResponse());
    await (await makeCrawler(fetchImpl)).syncFeed(FEED);
    const names = Object.keys(sentHeaders(fetchImpl)).map(n => n.toLowerCase());
    expect(names).not.toContain('cache-control');
    expect(names).not.toContain('pragma');
  });

  it('logs once, on the first fetch, whether a contact URL is set (never its value)', async () => {
    vi.stubEnv('CEVIORA_CONTACT_URL', 'https://ceviora.example/bot');
    const { logger } = await import('@/app/lib/monitoring/logger');
    const fetchImpl = vi.fn().mockImplementation(async () => xmlResponse());
    const crawler = await makeCrawler(fetchImpl);
    await crawler.syncFeed(FEED);
    await crawler.syncFeed(FEED);
    const calls = (logger.info as ReturnType<typeof vi.fn>).mock.calls.filter(
      c => String(c[0]).includes('contact URL')
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ configured: true });
    expect(JSON.stringify(calls)).not.toContain('ceviora.example');
  });

  it('reports configured: false when it is not set', async () => {
    const { logger } = await import('@/app/lib/monitoring/logger');
    const crawler = await makeCrawler(vi.fn().mockResolvedValue(xmlResponse()));
    await crawler.syncFeed(FEED);
    const call = (logger.info as ReturnType<typeof vi.fn>).mock.calls.find(c =>
      String(c[0]).includes('contact URL')
    );
    expect(call![1]).toEqual({ configured: false });
  });

  it('marks a 304 feed notModified in syncAll and counts it as not_modified', async () => {
    const { itemsCrawled } = await import('@/app/lib/monitoring/metrics');
    const store = {
      get: vi.fn().mockResolvedValue({ etag: '"a"' }),
      set: vi.fn(),
      delete: vi.fn(),
    };
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => xmlResponse('', {}, 304));
    const crawler = await makeCrawler(fetchImpl, store);
    (crawler as unknown as { delay: () => Promise<void> }).delay = async () =>
      undefined;
    const result = await crawler.syncAll([FEED]);
    expect(result.feeds).toEqual([
      { name: 'Example', items: 0, notModified: true },
    ]);
    expect(result.errors).toBe(0);
    expect(itemsCrawled.inc).toHaveBeenCalledWith(
      { source: 'rss', status: 'not_modified' },
      1
    );
  });

  it('no longer lists the retired NVD RSS feed and uses the current Schneier URL (LCC-4)', async () => {
    const { SEED_NEWS_FEEDS } = await import('@/prisma/seed-news-feeds');
    const urls = SEED_NEWS_FEEDS.map(f => f.url);
    expect(urls.some(u => u.includes('nvd.nist.gov'))).toBe(false);
    expect(urls).toContain('https://www.schneier.com/feed/atom/');
  });
});

describe('redirects, destination and size', () => {
  it('follows up to 3 redirects by hand', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(xmlResponse('', { location: '/a' }, 301))
      .mockResolvedValueOnce(xmlResponse('', { location: '/b' }, 302))
      .mockResolvedValueOnce(xmlResponse('', { location: '/c' }, 302))
      .mockResolvedValueOnce(xmlResponse('<rss/>'));
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).resolves.toEqual({
      processed: 0,
      failed: 0,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (const call of fetchImpl.mock.calls)
      expect((call[1] as RequestInit).redirect).toBe('manual');
  });

  it('refuses a 4th redirect without retrying', async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () =>
        xmlResponse('', { location: '/next' }, 302)
      );
    const crawler = await makeCrawler(fetchImpl);
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      'Destination not allowed'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['metadata address', 'https://169.254.169.254/latest/meta-data'],
    ['loopback', 'https://127.0.0.1/feed'],
    ['private 10/8', 'https://10.0.0.5/feed'],
    ['http downgrade', 'http://feeds.cisa.gov/feed'],
    ['internal name', 'https://db.internal/feed'],
  ])(
    'refuses a redirect to %s and fetches nothing further',
    async (_n, location) => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(xmlResponse('', { location }, 302));
      const crawler = await makeCrawler(fetchImpl);
      await expect(crawler.syncFeed(FEED)).rejects.toThrow(
        'Destination not allowed'
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(h.parseString).not.toHaveBeenCalled();
    }
  );

  it('refuses a redirect to a name that resolves to a private address', async () => {
    const { RSSCrawler } = await import('@/app/lib/news/rss-crawler');
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        xmlResponse('', { location: 'https://rebind.example.net/x' }, 302)
      );
    const crawler = new RSSCrawler({
      robots: allowAllRobots,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookup: async host =>
        host === 'rebind.example.net'
          ? [{ address: '10.1.2.3' }]
          : [{ address: '93.184.216.34' }],
    });
    await expect(crawler.syncFeed(FEED)).rejects.toThrow(
      'Destination not allowed'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a body larger than 5 MB (declared and streamed) without parsing or retrying', async () => {
    const { MAX_FEED_BYTES } = await import('@/app/lib/news/rss-crawler');
    const declared = vi
      .fn()
      .mockResolvedValue(
        xmlResponse('x', { 'content-length': String(MAX_FEED_BYTES + 1) })
      );
    await expect((await makeCrawler(declared)).syncFeed(FEED)).rejects.toThrow(
      'size limit'
    );
    expect(declared).toHaveBeenCalledTimes(1);

    const streamed = vi
      .fn()
      .mockResolvedValue(xmlResponse('x'.repeat(MAX_FEED_BYTES + 1)));
    await expect((await makeCrawler(streamed)).syncFeed(FEED)).rejects.toThrow(
      'size limit'
    );
    expect(streamed).toHaveBeenCalledTimes(1);
    expect(h.parseString).not.toHaveBeenCalled();
  });

  it('accepts a body of exactly 5 MB', async () => {
    const { MAX_FEED_BYTES } = await import('@/app/lib/news/rss-crawler');
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(xmlResponse('x'.repeat(MAX_FEED_BYTES)));
    await expect(
      (await makeCrawler(fetchImpl)).syncFeed(FEED)
    ).resolves.toEqual({ processed: 0, failed: 0 });
  });

  it('gives only the exact URL of a listed feed its larger limit, and only when the body came from that URL', async () => {
    const { MAX_FEED_BYTES, FEED_BYTE_LIMIT_OVERRIDES, feedByteLimit } =
      await import('@/app/lib/news/rss-crawler');
    const cisa = 'https://www.cisa.gov/cybersecurity-advisories/all.xml';
    expect(FEED_BYTE_LIMIT_OVERRIDES.get(cisa)).toBe(8 * 1024 * 1024);
    expect(feedByteLimit(cisa)).toBe(8 * 1024 * 1024);
    expect(feedByteLimit(cisa, cisa)).toBe(8 * 1024 * 1024);
    // a redirect to another URL (even an allowlisted one) keeps the default
    expect(feedByteLimit(cisa, 'https://www.securityweek.com/feed/')).toBe(
      MAX_FEED_BYTES
    );
    expect(feedByteLimit(cisa, '')).toBe(MAX_FEED_BYTES);
    for (const other of [
      'https://www.cisa.gov/cybersecurity-advisories/all.xml?x=1',
      'https://www.cisa.gov/cybersecurity-advisories/all.xml/',
      'https://www.cisa.gov/cybersecurity-advisories/ics.xml',
      'toString',
      '__proto__',
    ]) {
      expect(feedByteLimit(other)).toBe(MAX_FEED_BYTES);
    }
  });

  it('keeps every larger-limit URL equal to a listed feed URL in its normalized form', async () => {
    const { FEED_BYTE_LIMIT_OVERRIDES } =
      await import('@/app/lib/news/rss-crawler');
    const { SEED_NEWS_FEEDS } = await import('@/prisma/seed-news-feeds');
    const listed = new Set(SEED_NEWS_FEEDS.map(f => f.url));
    for (const key of FEED_BYTE_LIMIT_OVERRIDES.keys()) {
      expect(listed.has(key)).toBe(true);
      // what the admin screen stores (checkNewsFeedUrl(...).toString()) is the same string
      expect(new URL(key).toString()).toBe(key);
    }
  });

  it('accepts the listed feed over 5 MB, refuses it over its own limit or after a redirect, and warns near the limit', async () => {
    const { MAX_FEED_BYTES, feedByteLimit, FEED_SIZE_WARN_RATIO } =
      await import('@/app/lib/news/rss-crawler');
    const { logger } = await import('@/app/lib/monitoring/logger');
    const warn = vi.spyOn(logger, 'warn');
    const cisa = {
      ...FEED,
      url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml',
    };
    const at = (res: Response, url: string) => {
      Object.defineProperty(res, 'url', { value: url });
      return res;
    };
    const over5 = vi
      .fn()
      .mockImplementation(async () =>
        at(xmlResponse('x'.repeat(MAX_FEED_BYTES + 1)), cisa.url)
      );
    await expect((await makeCrawler(over5)).syncFeed(cisa)).resolves.toEqual({
      processed: 0,
      failed: 0,
    });
    expect(warn).not.toHaveBeenCalledWith(
      '[RSSCrawler] feed body is close to its size limit',
      expect.anything()
    );

    const near = vi
      .fn()
      .mockImplementation(async () =>
        at(
          xmlResponse(
            'x'.repeat(
              Math.ceil(feedByteLimit(cisa.url) * FEED_SIZE_WARN_RATIO) + 1
            )
          ),
          cisa.url
        )
      );
    await (await makeCrawler(near)).syncFeed(cisa);
    expect(warn).toHaveBeenCalledWith(
      '[RSSCrawler] feed body is close to its size limit',
      expect.objectContaining({ limit: feedByteLimit(cisa.url) })
    );

    const overOwn = vi.fn().mockImplementation(async () =>
      at(
        xmlResponse('x', {
          'content-length': String(feedByteLimit(cisa.url) + 1),
        }),
        cisa.url
      )
    );
    await expect((await makeCrawler(overOwn)).syncFeed(cisa)).rejects.toThrow(
      'size limit'
    );
    expect(overOwn).toHaveBeenCalledTimes(1);

    // the body came from another URL (the last hop of a redirect): the default limit applies
    const redirected = vi
      .fn()
      .mockImplementation(async () =>
        at(
          xmlResponse('x'.repeat(MAX_FEED_BYTES + 1)),
          'https://www.securityweek.com/feed/'
        )
      );
    await expect(
      (await makeCrawler(redirected)).syncFeed(cisa)
    ).rejects.toThrow('size limit');
    warn.mockRestore();
  });

  it('passes a timeout signal and treats a non-2xx as an error', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(xmlResponse('', {}, 500));
    const crawler = await makeCrawler(fetchImpl);
    (crawler as unknown as { retryDelay: number }).retryDelay = 0;
    await expect(crawler.syncFeed(FEED)).rejects.toThrow('Status code 500');
    expect((fetchImpl.mock.calls[0]![1] as RequestInit).signal).toBeInstanceOf(
      AbortSignal
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

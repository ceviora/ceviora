/**
 * The robots.txt gate (U-3): what each answer means (2xx rules, 4xx no restriction, 5xx / failure / 429 unavailable),
 * the 24 hour cache, and the SSRF edge (a redirect out of the allowlist, a private address, too many hops).
 * No network: fetch, DNS and Redis are injected.
 * @vitest-environment node
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  redis: { get: vi.fn(), set: vi.fn(), status: 'ready', disconnect: vi.fn() },
}));

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() },
}));
vi.mock('@/lib/config/redis.config', () => ({
  createRedisClient: () => h.redis,
}));

import {
  MAX_ROBOTS_BYTES,
  ROBOTS_UNAVAILABLE_TTL_SECONDS,
  parseRetryAfter,
  unavailableTtl,
  type RobotsEntry,
  ROBOTS_TIMEOUT_MS,
  ROBOTS_TTL_SECONDS,
  RedisRobotsStore,
  RobotsChecker,
  robotsKey,
  type RobotsStore,
} from '@/app/lib/news/robots-gate';

const publicLookup = async () => [{ address: '93.184.216.34' }];
const text = (
  body: string,
  status = 200,
  headers: Record<string, string> = {}
) => new Response(body, { status, headers });
const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

function memoryStore(initial: Record<string, RobotsEntry> = {}) {
  const map = new Map<string, RobotsEntry>(Object.entries(initial));
  const store = {
    get: vi.fn(async (host: string) => map.get(host) ?? null),
    set: vi.fn(async (host: string, entry: RobotsEntry, _ttl?: number) => {
      map.set(host, entry);
    }),
  } satisfies RobotsStore;
  return { store, map };
}

function makeChecker(
  fetchImpl: ReturnType<typeof vi.fn>,
  store: RobotsStore = memoryStore().store,
  lookup: (host: string) => Promise<Array<{ address: string }>> = publicLookup
) {
  return new RobotsChecker({
    userAgent: 'Ceviora-RSS/1.0 (+https://ops.example/c)',
    store,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    lookup,
  });
}

const FEED = new URL('https://www.cisa.gov/cybersecurity-advisories/all.xml');
const code = async (promise: Promise<unknown>) =>
  promise.then(
    () => 'allowed',
    (error: { code?: unknown; name?: string }) =>
      typeof error.code === 'string' ? error.code : error.name
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.redis.status = 'ready';
});
afterEach(() => {
  vi.useRealTimers();
});

describe('what each answer means', () => {
  it('2xx: the rules decide (Disallow refuses, Allow passes)', async () => {
    const deny = makeChecker(
      vi.fn().mockResolvedValue(text('User-agent: Ceviora-RSS\nDisallow: /'))
    );
    expect(await code(deny.assertAllowed(FEED))).toBe('robots-disallowed');

    const allow = makeChecker(
      vi
        .fn()
        .mockResolvedValue(
          text(
            'User-agent: *\nDisallow: /\n\nUser-agent: Ceviora-RSS\nAllow: /cybersecurity-advisories/'
          )
        )
    );
    expect(await code(allow.assertAllowed(FEED))).toBe('allowed');
  });

  it('2xx with an empty file: allowed', async () => {
    const checker = makeChecker(vi.fn().mockResolvedValue(text('')));
    expect(await code(checker.assertAllowed(FEED))).toBe('allowed');
  });

  it.each([400, 401, 403, 404, 410, 451])(
    '%s: no restriction',
    async status => {
      const checker = makeChecker(
        vi.fn().mockResolvedValue(text('User-agent: *\nDisallow: /', status))
      );
      expect(await code(checker.assertAllowed(FEED))).toBe('allowed');
    }
  );

  it.each([429, 500, 502, 503, 504])(
    '%s: unavailable, and the feed is not fetched',
    async status => {
      const checker = makeChecker(vi.fn().mockResolvedValue(text('', status)));
      expect(await code(checker.assertAllowed(FEED))).toBe(
        'robots-unavailable'
      );
    }
  );

  it('a network failure is unavailable', async () => {
    const checker = makeChecker(
      vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    );
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
  });

  it('a 3xx with no Location is unavailable (not a robots.txt)', async () => {
    const checker = makeChecker(
      vi.fn().mockResolvedValue(new Response(null, { status: 302 }))
    );
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
  });

  it('a body over the limit is unavailable (never read past the limit)', async () => {
    const checker = makeChecker(
      vi
        .fn()
        .mockResolvedValue(
          text(`User-agent: *\n${'#'.repeat(MAX_ROBOTS_BYTES + 1)}`)
        )
    );
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
  });

  it('reads a body of exactly the limit', async () => {
    const body = `User-agent: *\nDisallow: /cyber\n${'#'.repeat(MAX_ROBOTS_BYTES - 40)}`;
    expect(body.length).toBeLessThanOrEqual(MAX_ROBOTS_BYTES);
    const checker = makeChecker(vi.fn().mockResolvedValue(text(body)));
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
  });

  it('a request that does not answer within the timeout is unavailable', async () => {
    vi.useFakeTimers();
    const checker = makeChecker(vi.fn().mockReturnValue(new Promise(() => {})));
    const result = code(checker.assertAllowed(FEED));
    await vi.advanceTimersByTimeAsync(ROBOTS_TIMEOUT_MS + 10);
    expect(await result).toBe('robots-unavailable');
  });

  it("the feed's own deadline running out is a timeout, not a robots.txt problem", async () => {
    const checker = makeChecker(
      vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    );
    const signal = AbortSignal.abort(new DOMException('t', 'TimeoutError'));
    expect(await code(checker.assertAllowed(FEED, signal))).toBe(
      'TimeoutError'
    );
  });

  it('the error carries only a closed code (no host, no rule text)', async () => {
    const checker = makeChecker(
      vi
        .fn()
        .mockResolvedValue(
          text('User-agent: *\nDisallow: /secret-rule\nDisallow: /')
        )
    );
    const error = await checker.assertAllowed(FEED).catch((e: Error) => e);
    expect(String((error as Error).message)).not.toMatch(
      /cisa|secret-rule|93\.184/
    );
  });
});

describe('the request', () => {
  it('asks https://<host>/robots.txt with the crawler User-Agent, once per host (the cache serves the rest)', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(text('User-agent: *\nDisallow: /x'));
    const { store } = memoryStore();
    const checker = makeChecker(fetchImpl, store);

    await checker.assertAllowed(FEED);
    await checker.assertAllowed(new URL('https://www.cisa.gov/other.xml'));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://www.cisa.gov/robots.txt');
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(
      'Ceviora-RSS/1.0 (+https://ops.example/c)'
    );
    expect(init.redirect).toBe('manual');
  });

  it('works for a host whose allowlist entry names a path (feedburner)', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(text('User-agent: *\nDisallow:'));
    const checker = makeChecker(fetchImpl);
    await checker.assertAllowed(
      new URL('https://feeds.feedburner.com/TheHackersNews')
    );
    expect(fetchImpl.mock.calls[0]![0]).toBe(
      'https://feeds.feedburner.com/robots.txt'
    );
  });

  it('follows a redirect to another allowed host and applies that file', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirect('https://cisa.gov/robots.txt'))
      .mockResolvedValueOnce(text('User-agent: *\nDisallow: /cyber'));
    const checker = makeChecker(fetchImpl);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('the cache (24 hours, by host)', () => {
  it('keeps a 2xx and a 4xx result, and does not ask again', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(text('', 404));
    const { store, map } = memoryStore();
    const checker = makeChecker(fetchImpl, store);
    await checker.assertAllowed(FEED);
    await checker.assertAllowed(FEED);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(map.get('www.cisa.gov')).toEqual({ kind: 'allow-all' });

    const rules = makeChecker(
      vi.fn().mockResolvedValue(text('User-agent: *\nDisallow: /a')),
      store
    );
    await rules.assertAllowed(new URL('https://www.schneier.com/feed/atom/'));
    expect(map.get('www.schneier.com')).toEqual({
      kind: 'rules',
      rules: [{ allow: false, pattern: '/a' }],
    });
  });

  it('uses a cached policy with no request, and a cached Disallow still refuses', async () => {
    const fetchImpl = vi.fn();
    const { store } = memoryStore({
      'www.cisa.gov': {
        kind: 'rules',
        rules: [{ allow: false, pattern: '/cyber' }],
      },
    });
    const checker = makeChecker(fetchImpl, store);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([429, 503])(
    'remembers an unavailable answer (%s) for 30 minutes: the next feed of the host is refused with no request',
    async status => {
      const fetchImpl = vi.fn().mockResolvedValue(text('', status));
      const { store, map } = memoryStore();
      const checker = makeChecker(fetchImpl, store);
      expect(await code(checker.assertAllowed(FEED))).toBe(
        'robots-unavailable'
      );
      expect(map.get('www.cisa.gov')).toEqual({ kind: 'unavailable' });
      expect(store.set).toHaveBeenCalledWith(
        'www.cisa.gov',
        { kind: 'unavailable' },
        ROBOTS_UNAVAILABLE_TTL_SECONDS
      );
      expect(ROBOTS_UNAVAILABLE_TTL_SECONDS).toBe(1800);
      expect(await code(checker.assertAllowed(FEED))).toBe(
        'robots-unavailable'
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it('asks again once the remembered answer has expired (the store no longer has it)', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(text('', 503))
      .mockResolvedValueOnce(text('User-agent: *\nDisallow:'));
    const { store, map } = memoryStore();
    const checker = makeChecker(fetchImpl, store);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    map.clear(); // the TTL ran out
    expect(await code(checker.assertAllowed(FEED))).toBe('allowed');
  });

  it('does not remember an answer that ended because the feed deadline ran out', async () => {
    const { store, map } = memoryStore();
    const checker = makeChecker(
      vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      store
    );
    await code(
      checker.assertAllowed(
        FEED,
        AbortSignal.abort(new DOMException('t', 'TimeoutError'))
      )
    );
    expect(map.size).toBe(0);
  });
});

describe('Retry-After', () => {
  it.each([
    ['120', 1_000, 120],
    ['0', 1_000, 0],
    [' 7200 ', 1_000, 7200],
    [
      'Wed, 14 Nov 2029 00:10:00 GMT',
      Date.parse('Wed, 14 Nov 2029 00:00:00 GMT'),
      600,
    ],
    [
      'Wed, 14 Nov 2029 00:00:00 GMT',
      Date.parse('Wed, 14 Nov 2029 01:00:00 GMT'),
      0,
    ],
    ['soon', 1_000, null],
    ['-5', 1_000, null],
    ['1.5', 1_000, null],
    ['', 1_000, null],
    [null, 1_000, null],
  ])('%j -> %s seconds', (value, now, expected) => {
    expect(parseRetryAfter(value as string | null, now)).toBe(expected);
  });

  it.each([
    [null, 1800],
    [0, 1800],
    [60, 1800],
    [7200, 7200],
    [999_999, 86_400],
  ])('the unavailable TTL for %s is %s seconds', (retryAfter, expected) => {
    expect(unavailableTtl(retryAfter)).toBe(expected);
  });

  it('follows a Retry-After from the host (within the cap) when remembering', async () => {
    const { store } = memoryStore();
    const checker = makeChecker(
      vi
        .fn()
        .mockResolvedValue(
          new Response('', { status: 503, headers: { 'retry-after': '7200' } })
        ),
      store
    );
    await code(checker.assertAllowed(FEED));
    expect(store.set).toHaveBeenCalledWith(
      'www.cisa.gov',
      { kind: 'unavailable' },
      7200
    );
  });
});

describe('why robots.txt could not be read (closed reasons in the log, no host)', () => {
  const reasonOf = async (checker: RobotsChecker, url = FEED) => {
    h.warn.mockClear();
    await code(checker.assertAllowed(url));
    const call = h.warn.mock.calls.find(c =>
      String(c[0]).includes('robots.txt could not be read')
    );
    return call?.[1] as { reason: string } | undefined;
  };

  it.each([
    ['503', () => vi.fn().mockResolvedValue(text('', 503)), 'status-5xx'],
    ['500', () => vi.fn().mockResolvedValue(text('', 500)), 'status-5xx'],
    ['429', () => vi.fn().mockResolvedValue(text('', 429)), 'status-429'],
    [
      'a 3xx with no Location',
      () => vi.fn().mockResolvedValue(new Response(null, { status: 302 })),
      'status-other',
    ],
    [
      'a refused redirect',
      () =>
        vi.fn().mockResolvedValue(redirect('https://evil.example/robots.txt')),
      'redirect-refused',
    ],
    [
      'a network failure',
      () => vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      'network',
    ],
    [
      'an abort by timeout',
      () => vi.fn().mockRejectedValue(new DOMException('t', 'TimeoutError')),
      'timeout',
    ],
    [
      'a body over the limit',
      () => vi.fn().mockResolvedValue(text('#'.repeat(MAX_ROBOTS_BYTES + 1))),
      'too-large',
    ],
    [
      'more rules than are kept',
      () =>
        vi
          .fn()
          .mockResolvedValue(
            text(
              `User-agent: *\n${Array.from({ length: 5001 }, (_v, i) => `Disallow: /p${i}`).join('\n')}`
            )
          ),
      'too-many-rules',
    ],
  ])('%s -> %s', async (_name, make, reason) => {
    const logged = await reasonOf(makeChecker(make()));
    expect(logged).toEqual({ reason });
    expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/cisa|93\.184/);
  });

  it('a name that does not resolve -> dns', async () => {
    const checker = makeChecker(vi.fn(), memoryStore().store, async () => {
      throw new Error('ENOTFOUND');
    });
    expect(await reasonOf(checker)).toEqual({ reason: 'dns' });
  });

  it('a hang -> timeout', async () => {
    vi.useFakeTimers();
    const checker = makeChecker(vi.fn().mockReturnValue(new Promise(() => {})));
    const result = reasonOf(checker);
    await vi.advanceTimersByTimeAsync(ROBOTS_TIMEOUT_MS + 10);
    expect(await result).toEqual({ reason: 'timeout' });
  });

  it('a readable file logs nothing', async () => {
    h.warn.mockClear();
    await makeChecker(
      vi.fn().mockResolvedValue(text('User-agent: *\nDisallow:'))
    ).assertAllowed(FEED);
    expect(h.warn).not.toHaveBeenCalled();
  });
});

describe('RedisRobotsStore', () => {
  const policy: RobotsPolicy = {
    kind: 'rules',
    rules: [{ allow: false, pattern: '/x' }],
  };

  it('keys by the sha256 of the host, and sets a 24 hour TTL', async () => {
    h.redis.set.mockResolvedValue('OK');
    await new RedisRobotsStore().set('www.cisa.gov', policy);
    const key = `rss:robots:${createHash('sha256').update('www.cisa.gov').digest('hex')}`;
    expect(robotsKey('WWW.CISA.GOV')).toBe(key);
    expect(h.redis.set).toHaveBeenCalledWith(
      key,
      JSON.stringify(policy),
      'EX',
      ROBOTS_TTL_SECONDS
    );
    expect(ROBOTS_TTL_SECONDS).toBe(86_400);
  });

  it('reads back what it wrote', async () => {
    h.redis.get.mockResolvedValue(JSON.stringify(policy));
    expect(await new RedisRobotsStore().get('www.cisa.gov')).toEqual(policy);
  });

  it.each([
    ['nothing', null],
    ['not JSON', '{oops'],
    ['an unknown kind', JSON.stringify({ kind: 'disallow-all' })],
    [
      'a bad rule',
      JSON.stringify({ kind: 'rules', rules: [{ allow: 'y', pattern: '/' }] }),
    ],
  ])('treats %s as a miss', async (_name, raw) => {
    h.redis.get.mockResolvedValue(raw);
    expect(await new RedisRobotsStore().get('www.cisa.gov')).toBeNull();
  });

  it('fails open when Redis fails: a miss on read, a warning on write', async () => {
    h.redis.get.mockRejectedValue(new Error('down'));
    h.redis.set.mockRejectedValue(new Error('down'));
    const store = new RedisRobotsStore();
    expect(await store.get('www.cisa.gov')).toBeNull();
    await expect(store.set('www.cisa.gov', policy)).resolves.toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(2);
  });

  it('the checker still decides from the network when the cache is down', async () => {
    h.redis.get.mockRejectedValue(new Error('down'));
    h.redis.set.mockRejectedValue(new Error('down'));
    const checker = new RobotsChecker({
      userAgent: 'Ceviora-RSS/1',
      fetchImpl: vi
        .fn()
        .mockResolvedValue(text('User-agent: *\nDisallow: /')) as never,
      lookup: publicLookup,
    });
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
  });
});

describe('SSRF: the robots.txt request is as guarded as the feed request', () => {
  it.each([
    ['a host outside the allowlist', 'https://evil.example/robots.txt'],
    ['the metadata address', 'https://169.254.169.254/robots.txt'],
    ['a loopback literal', 'https://127.0.0.1/robots.txt'],
    ['http', 'http://www.cisa.gov/robots.txt'],
    ['a port', 'https://www.cisa.gov:8443/robots.txt'],
    ['credentials', 'https://user:pw@www.cisa.gov/robots.txt'],
    ['a look-alike host', 'https://cisa.gov.evil.example/robots.txt'],
  ])('a redirect to %s is not followed (unavailable)', async (_name, to) => {
    const fetchImpl = vi.fn().mockResolvedValue(redirect(to));
    const checker = makeChecker(fetchImpl);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the second request never leaves
  });

  it('a host that resolves to a private address is never requested', async () => {
    const fetchImpl = vi.fn();
    const checker = makeChecker(fetchImpl, memoryStore().store, async () => [
      { address: '10.0.0.5' },
    ]);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('an allowed host that answers a redirect and resolves to a private address on the next hop is refused', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(redirect('https://cisa.gov/robots.txt'));
    const checker = makeChecker(fetchImpl, memoryStore().store, async host =>
      host === 'cisa.gov'
        ? [{ address: '192.168.1.1' }]
        : [{ address: '93.184.216.34' }]
    );
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a redirect loop ends in unavailable after 4 requests', async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () =>
        redirect('https://www.cisa.gov/robots.txt')
      );
    const checker = makeChecker(fetchImpl);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('a hostile Location (not a URL) is unavailable', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(redirect('http://['));
    const checker = makeChecker(fetchImpl);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
  });
});

describe('what is written to Redis is what is read back (SEC-1)', () => {
  it('a rule made long by its percent-encoding is dropped at parse, so the entry still passes the schema: one request, then the cache serves', async () => {
    const data = new Map<string, string>();
    h.redis.get.mockImplementation(
      async (key: string) => data.get(key) ?? null
    );
    h.redis.set.mockImplementation(async (key: string, value: string) => {
      data.set(key, value);
      return 'OK';
    });
    // 300 characters of あ are 2700 characters once encoded: over the pattern limit, dropped; the other rule stays
    const body = `User-agent: *\nDisallow: /${'あ'.repeat(300)}\nDisallow: /cybersecurity-advisories/`;
    const fetchImpl = vi.fn().mockResolvedValue(text(body));
    const checker = new RobotsChecker({
      userAgent: 'Ceviora-RSS/1',
      fetchImpl: fetchImpl as never,
      lookup: publicLookup,
    });
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
    expect(data.size).toBe(1);
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-disallowed');
    expect(
      await code(checker.assertAllowed(new URL('https://www.cisa.gov/other')))
    ).toBe('allowed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const stored = JSON.parse([...data.values()][0]!);
    expect(stored.rules).toEqual([
      { allow: false, pattern: '/cybersecurity-advisories/' },
    ]);
  });

  it('keeps and serves an unavailable entry too', async () => {
    const data = new Map<string, string>();
    h.redis.get.mockImplementation(
      async (key: string) => data.get(key) ?? null
    );
    h.redis.set.mockImplementation(
      async (key: string, value: string, _ex: string, ttl: number) => {
        data.set(key, `${value}`);
        expect(ttl).toBe(1800);
        return 'OK';
      }
    );
    const fetchImpl = vi.fn().mockResolvedValue(text('', 500));
    const checker = new RobotsChecker({
      userAgent: 'Ceviora-RSS/1',
      fetchImpl: fetchImpl as never,
      lookup: publicLookup,
    });
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(await code(checker.assertAllowed(FEED))).toBe('robots-unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect([...data.values()]).toEqual(['{"kind":"unavailable"}']);
  });
});

describe('the host rule of the robots.txt request (SEC-3)', () => {
  it.each([
    ['feeds.feedburner.com', true],
    ['x.feeds.feedburner.com', false],
    ['feedburner.com', false],
    ['cisa.gov', true],
    ['www.cisa.gov', true],
    ['a.b.cisa.gov', true],
    ['evilcisa.gov', false],
    ['cisa.gov.evil.example', false],
  ])('%s -> allowed: %s', async (host, ok) => {
    // the feed host itself is checked by the feed rule; here the redirect target is what the robots rule judges
    const redirecting = makeChecker(
      vi
        .fn()
        .mockResolvedValueOnce(redirect(`https://${host}/robots.txt`))
        .mockResolvedValue(text('User-agent: *\nDisallow:'))
    );
    expect(await code(redirecting.assertAllowed(FEED))).toBe(
      ok ? 'allowed' : 'robots-unavailable'
    );
  });

  it('refuses https://x.feeds.feedburner.com/robots.txt with host-not-allowed', async () => {
    const { NEWS_ROBOTS_URL_OPTIONS } = await import('@/app/lib/news/feed-url');
    expect(() =>
      NEWS_ROBOTS_URL_OPTIONS.extraCheck!(
        new URL('https://x.feeds.feedburner.com/robots.txt')
      )
    ).toThrowError(expect.objectContaining({ code: 'host-not-allowed' }));
    expect(() =>
      NEWS_ROBOTS_URL_OPTIONS.extraCheck!(
        new URL('https://feeds.feedburner.com/robots.txt')
      )
    ).not.toThrow();
    expect(() =>
      NEWS_ROBOTS_URL_OPTIONS.extraCheck!(
        new URL('https://cisa.gov:8443/robots.txt')
      )
    ).toThrowError(expect.objectContaining({ code: 'port' }));
    expect(() =>
      NEWS_ROBOTS_URL_OPTIONS.extraCheck!(new URL('http://cisa.gov/robots.txt'))
    ).toThrowError(expect.objectContaining({ code: 'scheme' }));
  });
});

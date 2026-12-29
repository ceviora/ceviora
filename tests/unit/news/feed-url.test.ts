/**
 * checkNewsFeedUrl: https, no userinfo, port 443, a host on the news allowlist (host-allowlist.ts, in every
 * environment), and the same rule before every request of a fetch (every redirect hop). No network: fetch and DNS are
 * injected.
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';
import {
  NEWS_FEED_URL_OPTIONS,
  checkNewsFeedUrl,
  isAllowedNewsFeedHost,
  newsFeedAllowedDomains,
  newsFeedUrlProblem,
  urlRefusalReason,
} from '@/app/lib/news/feed-url';
import {
  UnsafeOutboundUrlError,
  safeOutboundFetch,
} from '@/lib/security/outbound-url';

const publicLookup = async () => [{ address: '93.184.216.34' }];

const GOOD = [
  'https://www.cisa.gov/cybersecurity-advisories/all.xml',
  'https://cisa.gov/feed',
  'https://www.schneier.com/feed/atom/',
  'https://feeds.feedburner.com/TheHackersNews',
  'https://www.cisa.gov:443/feed',
  'https://WWW.CISA.GOV/feed',
  'https://www.securityweek.com/feed/',
  'https://www.bleepingcomputer.com/feed/',
  'https://feeds.feedburner.com/TheHackersNews/',
];

const BAD: Array<[string, string, string]> = [
  // not news sources, though the general SSRF allowlist has them
  [
    'a github feed',
    'https://github.com/owner/repo/commits/main.atom',
    'host-not-allowed',
  ],
  [
    'a pypi feed',
    'https://pypi.org/rss/project/x/releases.xml',
    'host-not-allowed',
  ],
  ['an npm registry URL', 'https://registry.npmjs.org/x', 'host-not-allowed'],
  [
    'nvd',
    'https://nvd.nist.gov/feeds/xml/cve/misc/nvd-rss.xml',
    'host-not-allowed',
  ],
  [
    'another feedburner feed',
    'https://feeds.feedburner.com/SomeoneElse',
    'host-not-allowed',
  ],
  ['the feedburner root', 'https://feeds.feedburner.com/', 'host-not-allowed'],
  [
    'a feedburner path that only starts alike',
    'https://feeds.feedburner.com/TheHackersNewsEvil',
    'host-not-allowed',
  ],
  [
    'a feedburner subdomain',
    'https://a.feeds.feedburner.com/TheHackersNews',
    'host-not-allowed',
  ],
  [
    'a Cyrillic look-alike host',
    'https://www.cis\u0430.gov/feed',
    'host-not-allowed',
  ],
  [
    'an ideographic full stop after the host',
    'https://www.cisa.gov\u3002/feed',
    'host-not-allowed',
  ],
  [
    'a percent-encoded trailing dot',
    'https://www.cisa.gov%2e/feed',
    'host-not-allowed',
  ],
  ['http', 'http://www.cisa.gov/feed', 'scheme'],
  ['userinfo', 'https://user:pw@www.cisa.gov/feed', 'credentials'],
  ['username only', 'https://user@www.cisa.gov/feed', 'credentials'],
  ['port 8443', 'https://www.cisa.gov:8443/feed', 'port'],
  ['port 80 on https', 'https://www.cisa.gov:80/feed', 'port'],
  ['IPv4 literal', 'https://93.184.216.34/feed', 'host-not-allowed'],
  [
    'metadata address',
    'https://169.254.169.254/latest/meta-data',
    'blocked-host',
  ],
  ['loopback literal', 'https://127.0.0.1/feed', 'blocked-host'],
  ['private literal', 'https://10.0.0.5/feed', 'blocked-address'],
  ['IPv4-mapped IPv6', 'https://[::ffff:127.0.0.1]/feed', 'blocked-address'],
  ['IPv6 loopback', 'https://[::1]/feed', 'blocked-host'],
  ['not on the allowlist', 'https://example.com/feed', 'host-not-allowed'],
  [
    'suffix of an allowed name',
    'https://evilcisa.gov/feed',
    'host-not-allowed',
  ],
  [
    'allowed name as a prefix',
    'https://cisa.gov.evil.example/feed',
    'host-not-allowed',
  ],
  [
    'allowed name in the path',
    'https://evil.example/www.cisa.gov/feed',
    'host-not-allowed',
  ],
  ['trailing dot', 'https://www.cisa.gov./feed', 'host-not-allowed'],
  [
    'trailing dot on a foreign name',
    'https://evilcisa.gov./feed',
    'host-not-allowed',
  ],
  ['internal name', 'https://db.internal/feed', 'blocked-host'],
  ['no dot', 'https://intranet/feed', 'blocked-host'],
  ['not a URL', 'not a url', 'invalid-url'],
  ['empty', '', 'invalid-url'],
  ['file', 'file:///etc/passwd', 'scheme'],
];

describe('checkNewsFeedUrl', () => {
  it.each(GOOD)('accepts %s', raw => {
    expect(() => checkNewsFeedUrl(raw)).not.toThrow();
  });

  it.each(BAD)('refuses %s with a closed reason', (_name, raw, reason) => {
    let error: unknown;
    try {
      checkNewsFeedUrl(raw);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UnsafeOutboundUrlError);
    expect(urlRefusalReason(error)).toBe(reason);
    // nothing about the destination in the message
    expect((error as Error).message).toBe('Destination not allowed');
  });

  it('refuses a non-string and an over-long URL', () => {
    expect(() => checkNewsFeedUrl(42)).toThrow(UnsafeOutboundUrlError);
    expect(() =>
      checkNewsFeedUrl(`https://www.cisa.gov/${'a'.repeat(3000)}`)
    ).toThrow(UnsafeOutboundUrlError);
  });

  it('enforces the allowlist whatever NODE_ENV is', () => {
    for (const env of ['production', 'development', 'test']) {
      vi.stubEnv('NODE_ENV', env);
      expect(() => checkNewsFeedUrl('https://example.com/feed')).toThrow();
      expect(() => checkNewsFeedUrl('https://www.cisa.gov/feed')).not.toThrow();
    }
    vi.unstubAllEnvs();
  });

  it('matches a domain or its subdomain only', () => {
    const domains = newsFeedAllowedDomains();
    expect(isAllowedNewsFeedHost('cisa.gov', domains)).toBe(true);
    expect(isAllowedNewsFeedHost('a.b.cisa.gov', domains)).toBe(true);
    expect(isAllowedNewsFeedHost('evilcisa.gov', domains)).toBe(false);
    expect(isAllowedNewsFeedHost('cisa.gov.evil.example', domains)).toBe(false);
    expect(isAllowedNewsFeedHost('x.example', ['x.example'])).toBe(true);
  });

  it('maps an unknown error to invalid-url', () => {
    expect(urlRefusalReason(new Error('boom'))).toBe('invalid-url');
    expect(urlRefusalReason(new UnsafeOutboundUrlError('dns-failure'))).toBe(
      'invalid-url'
    );
  });
});

describe('every hop of a fetch', () => {
  const redirect = (location: string) =>
    new Response(null, { status: 302, headers: { location } });
  const run = (fetchImpl: ReturnType<typeof vi.fn>) =>
    safeOutboundFetch(
      'https://www.cisa.gov/feed',
      {},
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        lookup: publicLookup,
        ...NEWS_FEED_URL_OPTIONS,
      }
    );

  it('follows a redirect inside the allowlist', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirect('https://feeds.cisa.gov/x'))
      .mockResolvedValueOnce(new Response('<rss/>'));
    await expect(run(fetchImpl)).resolves.toBeInstanceOf(Response);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a host off the allowlist', 'https://example.com/x'],
    ['a look-alike host', 'https://evilcisa.gov/x'],
    ['a port', 'https://www.cisa.gov:8443/x'],
    ['http', 'http://www.cisa.gov/x'],
    ['userinfo', 'https://u:p@www.cisa.gov/x'],
    ['an IP literal', 'https://93.184.216.34/x'],
    ['the metadata address', 'https://169.254.169.254/x'],
    ['a trailing dot', 'https://www.cisa.gov./x'],
  ])(
    'refuses a redirect to %s and requests nothing further',
    async (_n, to) => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(redirect(to));
      await expect(run(fetchImpl)).rejects.toBeInstanceOf(
        UnsafeOutboundUrlError
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it('refuses a first URL off the allowlist without any request', async () => {
    const fetchImpl = vi.fn();
    await expect(
      safeOutboundFetch(
        'https://example.com/feed',
        {},
        {
          fetchImpl: fetchImpl as unknown as typeof fetch,
          lookup: publicLookup,
          ...NEWS_FEED_URL_OPTIONS,
        }
      )
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('newsFeedUrlProblem (the one rule, also used by the form)', () => {
  it('returns null for an acceptable URL, as a string or a URL', () => {
    expect(newsFeedUrlProblem('https://www.cisa.gov/feed')).toBeNull();
    expect(newsFeedUrlProblem(' https://www.cisa.gov/feed ')).toBeNull();
    expect(newsFeedUrlProblem(new URL('https://www.cisa.gov/feed'))).toBeNull();
  });

  it.each(
    BAD.filter(
      ([, , reason]) =>
        reason !== 'blocked-host' && reason !== 'blocked-address'
    )
  )('agrees with the server on %s', (_name, raw, reason) => {
    expect(newsFeedUrlProblem(raw)).toBe(reason);
  });

  it('takes the entries to apply (a host and a path, or a domain)', () => {
    expect(
      newsFeedUrlProblem('https://a.example/x/y', ['a.example/x'])
    ).toBeNull();
    expect(newsFeedUrlProblem('https://a.example/z', ['a.example/x'])).toBe(
      'host-not-allowed'
    );
    expect(
      newsFeedUrlProblem('https://b.a.example/z', ['a.example'])
    ).toBeNull();
  });

  it('is what isAllowedNewsFeedHost hints from: a path entry allows its host only', () => {
    expect(isAllowedNewsFeedHost('feeds.feedburner.com')).toBe(true);
    expect(isAllowedNewsFeedHost('a.feeds.feedburner.com')).toBe(false);
    expect(isAllowedNewsFeedHost('github.com')).toBe(false);
  });
});

describe('a listed host that resolves to a private address', () => {
  it.each(['10.0.0.5', '127.0.0.2', '169.254.169.254', '::1', '192.168.1.1'])(
    'is refused before any request (%s)',
    async address => {
      const fetchImpl = vi.fn();
      await expect(
        safeOutboundFetch(
          'https://www.cisa.gov/feed',
          {},
          {
            fetchImpl: fetchImpl as unknown as typeof fetch,
            lookup: async () => [{ address }],
            ...NEWS_FEED_URL_OPTIONS,
          }
        )
      ).rejects.toMatchObject({ code: 'blocked-address' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('is refused when only one of several answers is private', async () => {
    await expect(
      safeOutboundFetch(
        'https://www.cisa.gov/feed',
        {},
        {
          fetchImpl: vi.fn() as unknown as typeof fetch,
          lookup: async () => [
            { address: '93.184.216.34' },
            { address: '10.0.0.5' },
          ],
          ...NEWS_FEED_URL_OPTIONS,
        }
      )
    ).rejects.toMatchObject({ code: 'blocked-address' });
  });
});

describe('every feed in the seed list is allowed', () => {
  it('passes checkNewsFeedUrl', async () => {
    const { SEED_NEWS_FEEDS } = await import('@/prisma/seed-news-feeds');
    for (const feed of SEED_NEWS_FEEDS)
      expect(() => checkNewsFeedUrl(feed.url), feed.url).not.toThrow();
  });
});

describe('the cookie session cannot write from another origin', () => {
  it.each([
    ['POST', '/api/admin/news-feeds'],
    ['PATCH', '/api/admin/news-feeds/00000000-0000-4000-8000-000000000001'],
    ['DELETE', '/api/admin/news-feeds/00000000-0000-4000-8000-000000000001'],
  ])(
    '%s %s with the cookie and a cross-site request is refused (proxy.ts answers 403)',
    async (method, path) => {
      const { NextRequest } = await import('next/server');
      const { isCrossOriginCookieWrite } =
        await import('@/app/api/_lib/auth/same-origin');
      const make = (headers: Record<string, string>) =>
        new NextRequest(`http://localhost:33000${path}`, {
          method,
          headers: { cookie: 'access_token=x', ...headers },
        });
      expect(
        isCrossOriginCookieWrite(make({ 'sec-fetch-site': 'cross-site' }))
      ).toBe(true);
      expect(
        isCrossOriginCookieWrite(
          make({ origin: 'https://evil.example', host: 'localhost:33000' })
        )
      ).toBe(true);
      expect(isCrossOriginCookieWrite(make({}))).toBe(true);
      expect(
        isCrossOriginCookieWrite(make({ 'sec-fetch-site': 'same-origin' }))
      ).toBe(false);
    }
  );
});

// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { FEED_MAX_BYTES, FeedError, fetchFeedText, parseFeed } from '@/app/lib/vendors/feed';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';

const domains = ['blog.example.com', 'status.example.com'];
const FEED_URL = 'https://blog.example.com/feed.xml';
const publicLookup = async () => [{ address: '93.184.216.34' }];

const rss = (items: string) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;
const xmlResponse = (body: string, init: ResponseInit = {}) =>
  new Response(body, { status: 200, headers: { 'content-type': 'application/rss+xml' }, ...init });

describe('fetchFeedText: destination checks (SSRF)', () => {
  it('reads a feed from a vendor domain', async () => {
    const fetchImpl = vi.fn(async () => xmlResponse(rss('')));
    const text = await fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl });
    expect(text).toContain('<rss');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // redirects are never followed by fetch itself, and no credentials go out
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.redirect).toBe('manual');
    expect(init.credentials).toBe('omit');
  });

  it('refuses a name that resolves to an internal address, and never sends', async () => {
    const fetchImpl = vi.fn();
    for (const address of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
      await expect(
        fetchFeedText(FEED_URL, { domains, lookup: async () => [{ address }], fetchImpl })
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    // one internal address among public ones is enough to refuse
    await expect(
      fetchFeedText(FEED_URL, {
        domains,
        lookup: async () => [{ address: '93.184.216.34' }, { address: '10.0.0.5' }],
        fetchImpl,
      })
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a redirect to the metadata address', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } }))
      .mockResolvedValue(xmlResponse(rss('')));
    await expect(
      fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to an http URL or a mapped loopback literal', async () => {
    for (const location of ['http://blog.example.com/feed.xml', 'https://[::ffff:127.0.0.1]/feed.xml', 'https://127.0.0.1/']) {
      const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(null, { status: 301, headers: { location } }));
      await expect(
        fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses a redirect to a public host outside the vendor domains', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.example.org/feed.xml' } }));
    await expect(
      fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })
    ).rejects.toMatchObject({ code: 'host-not-allowed' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect that stays inside the vendor domains, checking each hop', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://status.example.com/feed.xml' } }))
      .mockResolvedValueOnce(xmlResponse(rss('')));
    await expect(fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })).resolves.toContain('<rss');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refuses http, userinfo, a host outside the domains and a literal IP as the source', async () => {
    const fetchImpl = vi.fn();
    for (const url of [
      'http://blog.example.com/feed.xml',
      'https://user:pw@blog.example.com/feed.xml',
      'https://evil.example.org/feed.xml',
      'https://[::ffff:127.0.0.1]/feed.xml',
      'https://169.254.169.254/',
    ]) {
      await expect(fetchFeedText(url, { domains, lookup: publicLookup, fetchImpl })).rejects.toBeInstanceOf(
        UnsafeOutboundUrlError
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a name whose lookup fails', async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchFeedText(FEED_URL, { domains, lookup: async () => Promise.reject(new Error('nx')), fetchImpl })
    ).rejects.toMatchObject({ code: 'dns-failure' });
  });

  it('refuses a non-2xx answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('x', { status: 500 }));
    await expect(fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })).rejects.toMatchObject({
      code: 'http-status',
    });
  });
});

describe('fetchFeedText: size and time limits', () => {
  it('refuses a declared Content-Length over the cap', async () => {
    const fetchImpl = vi.fn(async () => xmlResponse('x', { headers: { 'content-length': String(FEED_MAX_BYTES + 1) } }));
    await expect(fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl })).rejects.toMatchObject({
      code: 'too-large',
    });
  });

  it('stops reading a body that passes the cap even when no length is declared', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(100));
        if (pulled > 1000) controller.close();
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200 }));
    await expect(
      fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl, maxBytes: 1000 })
    ).rejects.toMatchObject({ code: 'too-large' });
    // it did not read the whole (endless) body
    expect(pulled).toBeLessThan(50);
  });

  it('aborts when the answer takes too long', async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    await expect(
      fetchFeedText(FEED_URL, { domains, lookup: publicLookup, fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 30 })
    ).rejects.toBeTruthy();
  });
});

describe('parseFeed', () => {
  it('reads RSS items', async () => {
    const items = await parseFeed(
      rss(
        '<item><title>GitHub breach</title><guid isPermaLink="false">g-1</guid><link>https://blog.example.com/a</link><pubDate>Tue, 10 Nov 2026 10:00:00 GMT</pubDate></item>'
      )
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'GitHub breach', guid: 'g-1', link: 'https://blog.example.com/a' });
    expect(items[0]!.publishedAt?.toISOString()).toBe('2026-11-10T10:00:00.000Z');
  });

  it('reads Atom entries (title with type, link rel alternate, updated as the fallback date)', async () => {
    const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title type="html">Security incident</title><id>tag:x,2026:1</id>
      <link rel="self" href="https://blog.example.com/self"/><link rel="alternate" href="https://blog.example.com/post"/>
      <updated>2026-11-10T10:00:00Z</updated></entry></feed>`;
    const items = await parseFeed(atom);
    expect(items[0]).toMatchObject({ title: 'Security incident', guid: 'tag:x,2026:1', link: 'https://blog.example.com/post' });
    expect(items[0]!.publishedAt?.toISOString()).toBe('2026-11-10T10:00:00.000Z');
  });

  it('refuses a DTD and entity declarations (no expansion, no external entity)', async () => {
    const lol = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><rss><channel><item><title>&b;</title></item></channel></rss>`;
    await expect(parseFeed(lol)).rejects.toMatchObject({ code: 'dtd-not-allowed' });
    const xxe = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><item><title>&x;</title></item></channel></rss>`;
    await expect(parseFeed(xxe)).rejects.toMatchObject({ code: 'dtd-not-allowed' });
    await expect(parseFeed('<!doctype rss><rss/>')).rejects.toMatchObject({ code: 'dtd-not-allowed' });
    await expect(parseFeed('<!  ENTITY x "y"><rss/>')).rejects.toMatchObject({ code: 'dtd-not-allowed' });
  });

  it('refuses a document over the size cap', async () => {
    await expect(parseFeed(rss('x'.repeat(2000)), 1000)).rejects.toMatchObject({ code: 'too-large' });
  });

  it('refuses malformed XML and unknown formats', async () => {
    await expect(parseFeed('<rss><channel>')).rejects.toBeInstanceOf(FeedError);
    await expect(parseFeed('<html><body/></html>')).rejects.toMatchObject({ code: 'unsupported-format' });
  });

  it('caps the number of items read', async () => {
    const many = Array.from({ length: 300 }, (_, i) => `<item><title>t${i}</title><guid>g${i}</guid></item>`).join('');
    expect(await parseFeed(rss(many))).toHaveLength(100);
  });
});

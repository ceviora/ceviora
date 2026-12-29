// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  MAX_PLAYBOOK_STEPS,
  MAX_SOURCES,
  PLAYBOOK_TEXT_MAX,
  parseAliases,
  parseDomains,
  parseRevokePlaybook,
  parseVendorSources,
} from '@/app/lib/vendors/schemas';

const domains = ['status.example.com', 'blog.example.com'];
const feed = (url: string, kind: string = 'rss') => ({ url, kind });

describe('vendor sources', () => {
  it('accepts https feeds on the vendor domains', () => {
    const parsed = parseVendorSources(
      [feed('https://blog.example.com/feed.xml'), feed('https://status.example.com/a.atom', 'atom')],
      domains
    );
    expect(parsed.ok).toBe(true);
  });

  it('accepts an empty list', () => {
    expect(parseVendorSources([], domains)).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['http', 'http://blog.example.com/feed.xml'],
    ['userinfo', 'https://user:pass@blog.example.com/feed.xml'],
    ['userinfo without password', 'https://user@blog.example.com/feed.xml'],
    ['query', 'https://blog.example.com/feed.xml?token=abc'],
    ['empty query', 'https://blog.example.com/feed.xml?'],
    ['fragment', 'https://blog.example.com/feed.xml#x'],
    ['port', 'https://blog.example.com:8443/feed.xml'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/xml,<rss/>'],
    ['host outside domains', 'https://evil.example.org/feed.xml'],
    ['subdomain of a domain', 'https://x.blog.example.com/feed.xml'],
    ['lookalike suffix', 'https://blog.example.com.evil.test/feed.xml'],
    ['ipv4 literal', 'https://127.0.0.1/feed.xml'],
    ['ipv4-mapped ipv6 literal', 'https://[::ffff:127.0.0.1]/feed.xml'],
    ['metadata address', 'https://169.254.169.254/latest'],
    ['not a url', 'not a url'],
  ])('refuses %s', (_name, url) => {
    expect(parseVendorSources([feed(url)], domains).ok).toBe(false);
  });

  it('refuses unknown keys such as headers (no authenticated feeds)', () => {
    const withHeaders = [
      { url: 'https://blog.example.com/f.xml', kind: 'rss', headers: { authorization: 'Bearer x' } },
    ];
    expect(parseVendorSources(withHeaders, domains).ok).toBe(false);
    expect(parseVendorSources([{ url: 'https://blog.example.com/f.xml', kind: 'rss', auth: 'x' }], domains).ok).toBe(
      false
    );
  });

  it('refuses an unknown kind, a non-array, and too many sources', () => {
    expect(parseVendorSources([feed('https://blog.example.com/f.xml', 'json')], domains).ok).toBe(false);
    expect(parseVendorSources({ url: 'https://blog.example.com/f.xml' }, domains).ok).toBe(false);
    expect(parseVendorSources(null, domains).ok).toBe(false);
    const many = Array.from({ length: MAX_SOURCES + 1 }, () => feed('https://blog.example.com/f.xml'));
    expect(parseVendorSources(many, domains).ok).toBe(false);
    expect(parseVendorSources(many.slice(0, MAX_SOURCES), domains).ok).toBe(true);
  });

  it('fails closed when the domains themselves are bad', () => {
    expect(parseVendorSources([], [])).toEqual({ ok: false });
    expect(parseVendorSources([], ['bad host'])).toEqual({ ok: false });
    expect(parseVendorSources([], null)).toEqual({ ok: false });
  });
});

describe('revoke playbook', () => {
  it('accepts text with and without a url on a vendor domain', () => {
    const parsed = parseRevokePlaybook(
      [{ text: 'Revoke the token' }, { text: 'Open settings', url: 'https://status.example.com/settings' }],
      domains
    );
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ['javascript url', { text: 'x', url: 'javascript:alert(1)' }],
    ['url outside domains', { text: 'x', url: 'https://evil.example.org/a' }],
    ['url with userinfo', { text: 'x', url: 'https://u:p@status.example.com/a' }],
    ['http url', { text: 'x', url: 'http://status.example.com/a' }],
    ['empty text', { text: '' }],
    ['text too long', { text: 'a'.repeat(PLAYBOOK_TEXT_MAX + 1) }],
    ['bidi override in text', { text: 'revoke \u202egnp.exe' }],
    ['zero-width in text', { text: 'rev\u200boke' }],
    ['control in text', { text: 'rev\u0007oke' }],
    ['unknown key', { text: 'x', html: '<b>x</b>' }],
  ])('refuses %s', (_name, step) => {
    expect(parseRevokePlaybook([step], domains).ok).toBe(false);
  });

  it('allows the text at its limit and caps the number of steps', () => {
    expect(parseRevokePlaybook([{ text: 'a'.repeat(PLAYBOOK_TEXT_MAX) }], domains).ok).toBe(true);
    const steps = Array.from({ length: MAX_PLAYBOOK_STEPS + 1 }, () => ({ text: 'x' }));
    expect(parseRevokePlaybook(steps, domains).ok).toBe(false);
  });

  it('is fail-closed on read: one bad step makes the whole playbook unavailable', () => {
    expect(
      parseRevokePlaybook([{ text: 'ok' }, { text: 'bad', url: 'http://status.example.com/a' }], domains)
    ).toEqual({ ok: false });
  });
});

describe('domains and aliases', () => {
  it('normalises case and refuses non-hostnames', () => {
    expect(parseDomains(['Status.Example.COM', 'status.example.com'])).toEqual(['status.example.com']);
    for (const bad of [['a b.com'], ['localhost'], ['http://a.com'], ['a.com/x'], [''], [1], 'a.com', []]) {
      expect(parseDomains(bad)).toBeNull();
    }
  });

  it('bounds aliases but keeps them as plain text', () => {
    expect(parseAliases(['GitHub', 'C++'])).toEqual(['GitHub', 'C++']);
    expect(parseAliases(['(a+)+$'])).toEqual(['(a+)+$']);
    expect(parseAliases(['x'])).toBeNull();
    expect(parseAliases(['a'.repeat(121)])).toBeNull();
    expect(parseAliases([])).toBeNull();
    expect(parseAliases(['bad\nalias'])).toBeNull();
  });
});

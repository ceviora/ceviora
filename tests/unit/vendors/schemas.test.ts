// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  CreateVendorSchema,
  mergeVendorFields,
  validateVendorFields,
} from '@/app/lib/vendors/api-schemas';
import { safeHttpsUrl } from '@/app/lib/vendors/https-url';
import {
  parseAliases,
  parseDomains,
  parseRevokePlaybook,
  parseVendorSources,
} from '@/app/lib/vendors/schemas';

const base = {
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme'],
  domains: ['acme.example'],
  sources: [],
  revokePlaybook: [],
};

describe('safeHttpsUrl (the check before a link is rendered)', () => {
  it('accepts https only, without userinfo', () => {
    expect(safeHttpsUrl('https://acme.example/a')?.hostname).toBe(
      'acme.example'
    );
    for (const bad of [
      'http://acme.example',
      'javascript:alert(1)',
      'data:text/html,x',
      'https://u:p@acme.example',
      'not a url',
      42,
      null,
      'https://acme.example/' + 'a'.repeat(2048),
    ])
      expect(safeHttpsUrl(bad)).toBeNull();
  });
});

describe('the writer refuses what the reader (schemas.ts, used by loadVendors) refuses', () => {
  const src = (url: string) => ({ url, kind: 'rss' });
  // Each row is something the V-A reader does not accept
  const rows: [string, object][] = [
    ['a subdomain source', { sources: [src('https://status.acme.example/f')] }],
    ['a source with a port', { sources: [src('https://acme.example:8443/f')] }],
    [
      'a source with a fragment',
      { sources: [src('https://acme.example/f#x')] },
    ],
    ['a source with a query', { sources: [src('https://acme.example/f?x=1')] }],
    [
      'a source with userinfo',
      { sources: [src('https://u:p@acme.example/f')] },
    ],
    ['empty domains', { domains: [], sources: [] }],
    ['an invalid domain', { domains: ['not a host'] }],
    ['a one-character alias', { aliases: ['A'] }],
    ['no aliases', { aliases: [] }],
    [
      'a playbook url outside domains',
      { revokePlaybook: [{ text: 'x', url: 'https://evil.example/' }] },
    ],
    [
      'a playbook subdomain url',
      { revokePlaybook: [{ text: 'x', url: 'https://a.acme.example/' }] },
    ],
    [
      'a playbook text with a control character',
      { revokePlaybook: [{ text: 'a' + String.fromCharCode(7) + 'b' }] },
    ],
  ];

  it.each(rows)('%s', (_name, over) => {
    const body = { ...base, ...over };
    expect(CreateVendorSchema.safeParse(body).success).toBe(false);
    // ... and that is because the reader functions refuse it, not a rule of this module
    const reader =
      parseDomains(body.domains) !== null &&
      parseAliases(body.aliases) !== null &&
      parseVendorSources(body.sources, body.domains).ok &&
      parseRevokePlaybook(body.revokePlaybook, body.domains).ok;
    expect(reader).toBe(false);
  });

  it('a body the reader accepts is accepted, with normalized lists', () => {
    const body = {
      ...base,
      domains: ['ACME.example'],
      sources: [src('https://acme.example/feed.xml')],
      revokePlaybook: [{ text: 'Rotate', url: 'https://acme.example/keys' }],
    };
    const parsed = CreateVendorSchema.parse(body);
    expect(parsed.domains).toEqual(['acme.example']);
    expect(parsed.sources).toEqual(body.sources);
    expect(
      validateVendorFields(parsed).ok && parseDomains(parsed.domains)
    ).toEqual(['acme.example']);
  });
});

describe('mergeVendorFields (partial update)', () => {
  const stored = {
    aliases: ['Acme'],
    domains: ['acme.example', 'other.example'],
    sources: [{ url: 'https://acme.example/f.xml', kind: 'rss' }],
    revokePlaybook: [],
  };

  it('keeps what is not sent and validates the final whole', () => {
    expect(mergeVendorFields(stored, { aliases: ['Acme Cloud'] }).ok).toBe(
      true
    );
    // domains change away from the stored source
    expect(mergeVendorFields(stored, { domains: ['other.example'] }).ok).toBe(
      false
    );
    expect(
      mergeVendorFields(stored, {
        domains: ['other.example'],
        sources: [{ url: 'https://other.example/f.xml', kind: 'rss' }],
      }).ok
    ).toBe(true);
  });

  it('SEC-3: a stored sources that no longer parses is refused when sources is not sent', () => {
    const bad = {
      ...stored,
      sources: [{ url: 'http://acme.example/f.xml', kind: 'rss' }],
    };
    expect(mergeVendorFields(bad, { aliases: ['Acme Cloud'] }).ok).toBe(false);
    // sending a corrected one fixes it
    expect(
      mergeVendorFields(bad, {
        sources: [{ url: 'https://acme.example/f.xml', kind: 'rss' }],
      }).ok
    ).toBe(true);
  });
});

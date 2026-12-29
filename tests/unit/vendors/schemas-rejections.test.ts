// @vitest-environment node
/** Rejection tables of the request bodies (the DB test keeps three of them as route-level proof). */
import { describe, expect, it } from 'vitest';
import {
  CreateVendorSchema,
  ManualIncidentSchema,
  UpdateVendorSchema,
} from '@/app/lib/vendors/api-schemas';

const chr = (...codes: number[]) => String.fromCharCode(...codes);
const base = {
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme'],
  domains: ['acme.example'],
  sources: [],
  revokePlaybook: [],
};
const src = (url: string, extra: object = {}) => ({
  url,
  kind: 'rss',
  ...extra,
});

describe('CreateVendorSchema rejections', () => {
  const rejects = (over: object) =>
    expect(CreateVendorSchema.safeParse({ ...base, ...over }).success).toBe(
      false
    );

  it.each([
    ['an http url', [src('http://acme.example/f')]],
    ['userinfo', [src('https://u:p@acme.example/f')]],
    ['a query', [src('https://acme.example/f?token=1')]],
    ['a host outside domains', [src('https://evil.example/f')]],
    ['a lookalike host', [src('https://evilacme.example/f')]],
    ['an unknown source key', [src('https://acme.example/f', { h: 1 })]],
    ['a bad kind', [src('https://acme.example/f', { kind: 'json' })]],
    [
      'too many sources',
      Array.from({ length: 6 }, () => src('https://acme.example/f')),
    ],
  ])('sources: %s', (_n, sources) => rejects({ sources }));

  it.each([
    ['a url outside domains', [{ text: 'x', url: 'https://evil.example/' }]],
    ['a javascript: url', [{ text: 'x', url: 'javascript:alert(1)' }]],
    ['an unknown key', [{ text: 'x', html: '<b>' }]],
    ['an overlong text', [{ text: 'x'.repeat(501) }]],
    ['too many steps', Array.from({ length: 21 }, () => ({ text: 'x' }))],
    ['a control character', [{ text: 'Rot' + chr(0) + 'ate' }]],
    ['a bidi override', [{ text: 'Rot' + chr(0x202e) + 'ate' }]],
  ])('playbook: %s', (_n, revokePlaybook) => rejects({ revokePlaybook }));

  it('an unknown top-level key', () => rejects({ admin: true }));
  it('a bad slug', () => rejects({ slug: 'Not A Slug' }));

  it('cleans the display name', () => {
    const parsed = CreateVendorSchema.parse({
      ...base,
      displayName:
        'Ac' + chr(0x202e) + 'me' + chr(0x200b) + ' Cl' + chr(7) + 'oud',
    });
    expect(parsed.displayName).toBe('Acme Cloud');
  });
});

describe('UpdateVendorSchema', () => {
  it('is strict', () => {
    const id = crypto.randomUUID();
    expect(UpdateVendorSchema.safeParse({ vendorId: id }).success).toBe(true);
    expect(
      UpdateVendorSchema.safeParse({ vendorId: id, slug: 'new' }).success
    ).toBe(false);
    expect(UpdateVendorSchema.safeParse({ vendorId: 'x' }).success).toBe(false);
  });
});

describe('ManualIncidentSchema rejections', () => {
  const ok = {
    vendorId: crypto.randomUUID(),
    title: 'Reported breach',
    sourceUrl: 'https://acme.example/news/1',
    publishedAt: '2026-11-10T00:00:00.000Z',
    confidence: 'suspected',
  };

  it('accepts the base body', () => {
    expect(ManualIncidentSchema.safeParse(ok).success).toBe(true);
  });

  it('cleans the title and cuts it to the column like a feed title', () => {
    const parsed = ManualIncidentSchema.parse({
      ...ok,
      title: 'x'.repeat(400) + chr(0x202e),
    });
    expect(parsed.title).toHaveLength(300);
  });

  it.each([
    ['an http url', { sourceUrl: 'http://acme.example/i' }],
    ['a javascript: url', { sourceUrl: 'javascript:alert(1)' }],
    ['userinfo', { sourceUrl: 'https://u:p@acme.example/i' }],
    ['an empty title', { title: chr(0x200b) + ' ' }],
    ['a bad date', { publishedAt: 'yesterday' }],
    ['an unknown key', { sourceKey: 'mine' }],
  ])('%s', (_n, over) => {
    expect(ManualIncidentSchema.safeParse({ ...ok, ...over }).success).toBe(
      false
    );
  });
});

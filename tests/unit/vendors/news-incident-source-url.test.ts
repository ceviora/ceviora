/**
 * A stored SecurityNews.url is checked again where it becomes the source link of an incident: only https survives,
 * whatever an older row holds (javascript:, data:, relative, protocol-relative, http).
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  ingestVendorNews,
  type ParsedVendor,
} from '@/app/lib/vendors/incidents';

const vendor: ParsedVendor = {
  id: 'v1',
  slug: 'acme',
  aliases: ['Acme'],
  domains: ['acme.example'],
  sources: [],
};

const urls = [
  'https://news.example/a',
  'http://news.example/b',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  '/relative',
  '//evil.example/x',
  null,
];

describe('ingestVendorNews source links', () => {
  it('keeps an https link and turns every other value into an empty link', async () => {
    const now = new Date('2026-11-20T00:00:00Z');
    const createMany = vi.fn(async () => ({ count: 1 }));
    const db = {
      securityNews: {
        findMany: vi.fn(async () =>
          urls.map((url, i) => ({
            id: `n${i}`,
            title: 'Acme data breach confirmed',
            url,
            publishedAt: new Date('2026-11-19T00:00:00Z'),
          }))
        ),
      },
      vendorIncident: { createMany },
    } as unknown as PrismaClient;
    await ingestVendorNews(db, [vendor], { now });
    const data = (
      createMany.mock.calls as unknown as Array<
        [{ data: Array<{ sourceUrl: string }> }]
      >
    )[0]![0].data;
    expect(data.map(d => d.sourceUrl)).toEqual([
      'https://news.example/a',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
  });
});

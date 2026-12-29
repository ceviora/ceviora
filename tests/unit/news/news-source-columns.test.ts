import { describe, expect, it } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';
import { FEED_SELECT } from '@/app/lib/news/feeds';

describe('security_news_sources columns', () => {
  it('no longer has the unused apiKey / fetchInterval / settings columns', () => {
    const fields = Object.keys(Prisma.SecurityNewsSourceScalarFieldEnum);
    for (const dropped of ['apiKey', 'fetchInterval', 'settings'])
      expect(fields).not.toContain(dropped);
  });

  it('returns a feed through an explicit select of known columns only', () => {
    const fields = Object.keys(Prisma.SecurityNewsSourceScalarFieldEnum);
    expect(Object.keys(FEED_SELECT).sort()).toEqual(
      [
        'id',
        'name',
        'url',
        'type',
        'isActive',
        'registeredAt',
        'lastFetchedAt',
        'lastSuccessAt',
        'lastFetchStatus',
        'lastFetchError',
        'lastItemCount',
      ].sort()
    );
    for (const key of Object.keys(FEED_SELECT)) expect(fields).toContain(key);
  });
});

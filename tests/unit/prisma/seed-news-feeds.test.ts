/**
 * The seed registers the news feeds only on request (SEED_NEWS_FEEDS=true) and only with an operator contact URL (the
 * same rule as POST /api/admin/news-feeds), and never undoes an operator's change. prisma/seed.ts runs main() on
 * import, so the registration lives in prisma/seed-news-register.ts and is driven here with a fake client.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { seedNewsFeeds, type SeedNewsDb } from '@/prisma/seed-news-register';
import { SEED_NEWS_FEEDS } from '@/prisma/seed-news-feeds';

const CONTACT = 'https://ops.example/contact';

type Row = { id: string; name: string; url: string | null };

/** A fake table: findFirst matches a row by URL or name in any state; create adds one. */
function fakeDb(existing: Row[] = []) {
  const rows = [...existing];
  const create = vi.fn(
    async ({ data }: { data: { name: string; url: string } }) => {
      rows.push({ id: `n${rows.length}`, name: data.name, url: data.url });
      return { id: 'x' };
    }
  );
  const findFirst = vi.fn(
    async ({ where }: { where: { OR: [{ url: string }, { name: string }] } }) =>
      rows.find(
        r => r.url === where.OR[0].url || r.name === where.OR[1].name
      ) ?? null
  );
  return {
    db: { securityNewsSource: { findFirst, create } } as unknown as SeedNewsDb,
    create,
    rows,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('seedNewsFeeds', () => {
  it('registers nothing by default, even with a contact URL, and says nothing', async () => {
    const { db, create } = fakeDb();
    const warn = vi.fn();
    expect(
      await seedNewsFeeds(db, { CEVIORA_CONTACT_URL: CONTACT }, warn)
    ).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['', 'false', '1', 'TRUE', 'yes', ' true'])(
    'registers nothing for SEED_NEWS_FEEDS=%j (only the exact value true opts in)',
    async value => {
      const { db, create } = fakeDb();
      const env = { SEED_NEWS_FEEDS: value, CEVIORA_CONTACT_URL: CONTACT };
      expect(await seedNewsFeeds(db, env, vi.fn())).toBe(0);
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('registers the 4 listed feeds, active and registered, and returns the number created', async () => {
    const { db, create } = fakeDb();
    const env = { SEED_NEWS_FEEDS: 'true', CEVIORA_CONTACT_URL: CONTACT };
    expect(await seedNewsFeeds(db, env, vi.fn())).toBe(4);
    expect(SEED_NEWS_FEEDS).toHaveLength(4);
    expect(create).toHaveBeenCalledTimes(4);
    for (const [i, feed] of SEED_NEWS_FEEDS.entries()) {
      const { data } = create.mock.calls[i]![0];
      expect(data).toMatchObject({
        name: feed.name,
        url: feed.url,
        type: 'RSS',
        isActive: true,
      });
      expect(data.registeredAt).toBeInstanceOf(Date);
    }
  });

  it('is idempotent: a second run creates nothing and returns 0', async () => {
    const { db, create } = fakeDb();
    const env = { SEED_NEWS_FEEDS: 'true', CEVIORA_CONTACT_URL: CONTACT };
    await seedNewsFeeds(db, env, vi.fn());
    create.mockClear();
    expect(await seedNewsFeeds(db, env, vi.fn())).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not create a feed whose URL a row already has under another name (and returns only what it created)', async () => {
    const taken = SEED_NEWS_FEEDS[2]!;
    const { db, create } = fakeDb([
      { id: 'a', name: 'My own name', url: taken.url },
    ]);
    const env = { SEED_NEWS_FEEDS: 'true', CEVIORA_CONTACT_URL: CONTACT };
    expect(await seedNewsFeeds(db, env, vi.fn())).toBe(3);
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls.map(c => c[0].data.url)).not.toContain(taken.url);
  });

  it('does not bring back a feed that was renamed and unregistered (the row keeps the URL or the name)', async () => {
    const [renamed, kept] = [SEED_NEWS_FEEDS[0]!, SEED_NEWS_FEEDS[1]!];
    const { db, create } = fakeDb([
      // renamed, then unregistered: the row is still there with the URL
      { id: 'a', name: 'Renamed', url: renamed.url },
      // same name, another URL
      { id: 'b', name: kept.name, url: 'https://elsewhere.example/feed' },
    ]);
    const env = { SEED_NEWS_FEEDS: 'true', CEVIORA_CONTACT_URL: CONTACT };
    expect(await seedNewsFeeds(db, env, vi.fn())).toBe(2);
    const created = create.mock.calls.map(c => c[0].data.name);
    expect(created).not.toContain(renamed.name);
    expect(created).not.toContain(kept.name);
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['http', 'http://ops.example/contact'],
    ['with credentials', 'https://u:p@ops.example/contact'],
    ['not a URL', 'ops'],
  ])(
    'registers nothing and warns when SEED_NEWS_FEEDS=true but CEVIORA_CONTACT_URL is %s',
    async (_name, contact) => {
      const { db, create } = fakeDb();
      const warn = vi.fn();
      const env: NodeJS.ProcessEnv = { SEED_NEWS_FEEDS: 'true' };
      if (contact !== undefined) env['CEVIORA_CONTACT_URL'] = contact;
      expect(await seedNewsFeeds(db, env, warn)).toBe(0);
      expect(create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('CEVIORA_CONTACT_URL');
      // the value itself is not printed
      expect(String(warn.mock.calls[0]![0])).not.toContain('ops.example');
    }
  );

  it('does not read process.env when the injected env has no CEVIORA_CONTACT_URL', async () => {
    vi.stubEnv('CEVIORA_CONTACT_URL', CONTACT);
    try {
      const { db, create } = fakeDb();
      const warn = vi.fn();
      expect(await seedNewsFeeds(db, { SEED_NEWS_FEEDS: 'true' }, warn)).toBe(
        0
      );
      expect(create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('warns through console.warn by default', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = fakeDb();
    expect(await seedNewsFeeds(db, { SEED_NEWS_FEEDS: 'true' })).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toContain('CEVIORA_CONTACT_URL');
  });

  it('lists unique names and URLs', () => {
    expect(new Set(SEED_NEWS_FEEDS.map(f => f.name)).size).toBe(4);
    expect(new Set(SEED_NEWS_FEEDS.map(f => f.url)).size).toBe(4);
  });
});

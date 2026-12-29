// @vitest-environment node
/**
 * What the RSS job fetches and stores, against a real PostgreSQL (no network: fetch, DNS and Redis are faked).
 * Only registered, active RSS rows are fetched; none means no fetch; a database error fails the job and nothing is
 * fetched in its place (the seed list is not a fallback). Plus: items stored per source, the result of each fetch, a job for one feed.
 * Run it on a database of its own: it unregisters every feed before each test.
 *
 *   docker exec disc-it-pg psql -U postgres -c "CREATE DATABASE nf_fetch"
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_fetch pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_fetch DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/news/news-feeds-fetch.db.test.ts
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Job } from 'bullmq';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { SEED_NEWS_FEEDS } from '@/prisma/seed-news-feeds';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const h = vi.hoisted(() => ({
  redis: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
  },
  warn: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34' }],
}));
vi.mock('@/lib/security/outbound-url', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/security/outbound-url')>()),
  // The crawler pins the connection with node:https; this test drives the job through the stubbed global fetch
  pinnedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(input, init),
}));
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/config/redis.config')>()),
  createRedisClient: () => h.redis,
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: h.warn,
    error: vi.fn(),
  },
}));
vi.mock('@/app/api/_lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: h.warn,
    error: vi.fn(),
  },
}));

const rss = (items: Array<{ guid?: string; link: string; title: string }>) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items
    .map(
      i =>
        `<item><title>${i.title}</title><link>${i.link}</link>${
          i.guid ? `<guid>${i.guid}</guid>` : ''
        }<pubDate>Fri, 13 Nov 2026 00:00:00 GMT</pubDate><description>d</description></item>`
    )
    .join('')}</channel></rss>`;

describe.skipIf(!url)('RSS job against PostgreSQL', () => {
  let db: PrismaClient;
  let processRSSFetchJob: (job: Job) => Promise<{
    processed: number;
    errors: number;
    feeds: {
      name: string;
      items: number;
      error?: string;
      notModified?: boolean;
    }[];
  }>;
  const stamp = `${Date.now()}`;
  const tag = `nff-${stamp}`;
  let seq = 0;
  const fetched: string[] = [];
  /** url -> response; anything not listed answers an RSS body with one item named after the URL */
  const routes = new Map<string, () => Response>();

  const fakeFetch = vi.fn(async (input: string | URL | Request) => {
    const u = String(input);
    // robots.txt has its own tests; here it answers 404 (no restriction) and is not a feed request
    if (u.endsWith('/robots.txt')) {
      return new Response('not found', { status: 404 });
    }
    fetched.push(u);
    const route = routes.get(u);
    if (route) return route();
    return new Response(
      rss([{ guid: `g:${u}`, link: `${u}#item`, title: `Item of ${u}` }]),
      { headers: { 'content-type': 'application/rss+xml' } }
    );
  });

  const source = (extra: Record<string, unknown> = {}) => {
    const n = ++seq;
    return db.securityNewsSource.create({
      data: {
        name: `${tag}-${n}`,
        type: 'RSS',
        url: `https://feeds.cisa.gov/${tag}/${n}.xml`,
        registeredAt: new Date(),
        ...extra,
      },
    });
  };
  const runJob = (data: Record<string, unknown> = {}) =>
    processRSSFetchJob({ id: 'job-1', data } as unknown as Job);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    ({ processRSSFetchJob } =
      (await import('@/app/api/_lib/jobs/crawler-jobs')) as never);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fakeFetch);
    fetched.length = 0;
    routes.clear();
    // a database of its own: nothing is registered unless the test registers it
    await db.securityNewsSource.updateMany({ data: { registeredAt: null } });
  });

  afterAll(async () => {
    if (!db) return;
    vi.unstubAllGlobals();
    const names = [...SEED_NEWS_FEEDS.map(f => f.name)];
    const sources = await db.securityNewsSource.findMany({
      where: { OR: [{ name: { startsWith: tag } }, { name: { in: names } }] },
      select: { id: true },
    });
    const ids = sources.map(s => s.id);
    await db.securityNews.deleteMany({ where: { sourceId: { in: ids } } });
    await db.securityNewsSource.deleteMany({ where: { id: { in: ids } } });
    await db.jobQueue.deleteMany({ where: { name: 'fetch_rss' } });
    await db.systemMetrics.deleteMany({
      where: { metric: 'rss_fetch_duration' },
    });
    await db.$disconnect();
  });

  describe('registered feeds', () => {
    it('fetches the registered, active RSS rows and nothing else', async () => {
      const active = await source();
      const stopped = await source({ isActive: false });
      const legacy = await source({ registeredAt: null });
      const notRss = await source({ type: 'NVD' });
      await runJob();
      expect(fetched).toEqual([active.url]);
      for (const other of [stopped, legacy, notRss])
        expect(fetched).not.toContain(other.url);
      // nor the seed list
      for (const feed of SEED_NEWS_FEEDS)
        expect(fetched).not.toContain(feed.url);
      // and the others' rows are untouched
      for (const other of [stopped, legacy, notRss]) {
        const row = await db.securityNewsSource.findUniqueOrThrow({
          where: { id: other.id },
        });
        expect(row.lastFetchedAt).toBeNull();
        expect(row.lastFetchStatus).toBeNull();
      }
    });

    it('fetches nothing, warns, and does not fail when no feed is registered; the seed list is not used', async () => {
      const result = await runJob();
      expect(fetched).toEqual([]);
      expect(result).toMatchObject({ processed: 0, errors: 0, feeds: [] });
      expect(h.warn).toHaveBeenCalledWith(
        expect.stringContaining('no feed is registered and active')
      );
      expect(
        await db.securityNewsSource.count({
          where: {
            name: { in: SEED_NEWS_FEEDS.map(f => f.name) },
            registeredAt: { not: null },
          },
        })
      ).toBe(0);
    });

    it('fetches 30 and warns when more are registered and active', async () => {
      await Promise.all(Array.from({ length: 31 }, () => source()));
      await runJob();
      expect(fetched).toHaveLength(30);
      expect(h.warn).toHaveBeenCalledWith(
        expect.stringContaining('more feeds are registered'),
        expect.anything()
      );
    }, 60_000);

    it('fetches nothing when every registered feed is stopped', async () => {
      await source({ isActive: false });
      await runJob();
      expect(fetched).toEqual([]);
    });

    it('does not fetch a feed that was unregistered', async () => {
      const feed = await source();
      await db.securityNewsSource.update({
        where: { id: feed.id },
        data: { registeredAt: null, isActive: false },
      });
      await runJob();
      expect(fetched).toEqual([]);
    });

    it('fails the job on a database error and does not fall back to the seed list', async () => {
      const { prisma } = await import('@/app/lib/prisma');
      const spy = vi
        .spyOn(prisma.securityNewsSource, 'findMany')
        .mockRejectedValueOnce(new Error('db down'));
      await expect(runJob()).rejects.toThrow('db down');
      spy.mockRestore();
      expect(fetched).toEqual([]);
      const record = await db.jobQueue.findFirst({
        where: { name: 'fetch_rss' },
        orderBy: { createdAt: 'desc' },
      });
      expect(record?.status).toBe('FAILED');
    });

    it('stores items under their own source: the same guid in two sources is two rows, a second run adds none', async () => {
      const a = await source();
      const b = await source();
      const same = rss([
        { guid: 'shared-guid', link: 'https://x.example/1', title: 'Same' },
      ]);
      routes.set(a.url!, () => new Response(same));
      routes.set(b.url!, () => new Response(same));
      await runJob();
      await runJob();
      const rows = await db.securityNews.findMany({
        where: { externalId: 'shared-guid' },
      });
      expect(rows.map(r => r.sourceId).sort()).toEqual([a.id, b.id].sort());
    });

    it('drops an item without a guid and without a link, and keys a link-only item by its link', async () => {
      const a = await source();
      routes.set(
        a.url!,
        () =>
          new Response(
            `<rss version="2.0"><channel><title>t</title>
             <item><title>no identity</title></item>
             <item><title>link only</title><link>https://x.example/l</link></item>
             </channel></rss>`
          )
      );
      await runJob();
      const rows = await db.securityNews.findMany({
        where: { sourceId: a.id },
      });
      expect(rows.map(r => r.externalId)).toEqual(['https://x.example/l']);
    });
  });

  describe('the result of each fetch', () => {
    it('writes status, time, success time and item count for an ok feed', async () => {
      const a = await source();
      await runJob();
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: a.id },
      });
      expect(row).toMatchObject({
        lastFetchStatus: 'ok',
        lastFetchError: null,
        lastItemCount: 1,
      });
      expect(row.lastFetchedAt).not.toBeNull();
      expect(row.lastSuccessAt).not.toBeNull();
    });

    it('writes a closed code for a failure, keeps the earlier success time, and does not stop the other feeds', async () => {
      const good = await source();
      const earlier = new Date('2026-11-01T00:00:00Z');
      const bad = await source({ lastSuccessAt: earlier, lastItemCount: 5 });
      const off = await source();
      routes.set(bad.url!, () => new Response('nope', { status: 404 }));
      routes.set(
        off.url!,
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evilcisa.gov/x' },
          })
      );
      const result = await runJob();
      const rows = Object.fromEntries(
        (
          await db.securityNewsSource.findMany({
            where: { id: { in: [good.id, bad.id, off.id] } },
          })
        ).map(r => [r.id, r])
      );
      expect(rows[good.id]).toMatchObject({ lastFetchStatus: 'ok' });
      expect(rows[bad.id]).toMatchObject({
        lastFetchStatus: 'error',
        lastFetchError: 'http-status:404',
        lastItemCount: 5,
      });
      expect(rows[bad.id]!.lastSuccessAt).toEqual(earlier);
      expect(rows[off.id]).toMatchObject({
        lastFetchStatus: 'error',
        lastFetchError: 'url-not-allowed:host-not-allowed',
      });
      // the redirect off the allowlist was not followed
      expect(fetched).not.toContain('https://evilcisa.gov/x');
      expect(result.errors).toBe(2);
      expect(JSON.stringify(result)).not.toMatch(/evilcisa/);
    }, 30_000);

    it('does not fetch a stored URL that is no longer allowed, and says so with a code', async () => {
      const bad = await source({ url: 'https://example.com/feed.xml' });
      await runJob();
      expect(fetched).toEqual([]);
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: bad.id },
      });
      expect(row).toMatchObject({
        lastFetchStatus: 'error',
        lastFetchError: 'url-not-allowed:host-not-allowed',
      });
    });

    it('writes not_modified as a success, with the earlier item count', async () => {
      const a = await source({ lastItemCount: 7 });
      h.redis.get.mockResolvedValueOnce(JSON.stringify({ etag: '"v1"' }));
      routes.set(a.url!, () => new Response(null, { status: 304 }));
      await runJob();
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: a.id },
      });
      expect(row).toMatchObject({
        lastFetchStatus: 'not_modified',
        lastFetchError: null,
        lastItemCount: 7,
      });
      expect(row.lastSuccessAt).not.toBeNull();
    });
  });

  describe('a job for one feed (after a registration)', () => {
    it('fetches that feed only', async () => {
      const a = await source();
      await source();
      await runJob({ feedId: a.id });
      expect(fetched).toEqual([a.url]);
    });

    it('fetches nothing for a feed that is stopped, unregistered or unknown, and does not fail', async () => {
      const stopped = await source({ isActive: false });
      const legacy = await source({ registeredAt: null });
      for (const feedId of [
        stopped.id,
        legacy.id,
        '00000000-0000-4000-8000-0000000000aa',
        'x',
      ]) {
        await expect(runJob({ feedId })).resolves.toMatchObject({
          processed: 0,
        });
      }
      expect(fetched).toEqual([]);
    });
  });
});

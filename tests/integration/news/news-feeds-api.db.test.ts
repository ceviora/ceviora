// @vitest-environment node
/**
 * /api/admin/news-feeds against a real PostgreSQL: authorization (401 / 403 / ADMIN reads only / SUPER_ADMIN writes), the
 * URL attack inputs on a write, registration (terms, limit, 409s, taking over a legacy row), unregistering (the row and its
 * articles stay, the validators go), the audit row in the same transaction, and the keys of every response.
 * Run it on a database of its own: it registers and unregisters feeds, and the limit is global.
 *
 *   docker exec disc-it-pg psql -U postgres -c "CREATE DATABASE nf_api"
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_api pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_api DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/news/news-feeds-api.db.test.ts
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
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { SEED_NEWS_FEEDS } from '@/prisma/seed-news-feeds';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const h = vi.hoisted(() => ({
  redis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
  add: vi.fn(),
  queueDown: false,
}));
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/config/redis.config')>()),
  createRedisClient: () => h.redis,
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => {
    if (h.queueDown) throw new Error('redis down');
    return { getQueue: () => ({ add: h.add }) };
  },
}));

const FEED_KEYS = [
  'id',
  'isActive',
  'lastFetchError',
  'lastFetchStatus',
  'lastFetchedAt',
  'lastItemCount',
  'lastSuccessAt',
  'name',
  'registeredAt',
  'type',
  'url',
];

describe.skipIf(!url)('news feeds admin API against PostgreSQL', () => {
  let db: PrismaClient;
  let list: { GET: Handler; POST: Handler };
  let one: { PATCH: Handler; DELETE: Handler };
  const stamp = `${Date.now()}`;
  const tag = `nf-${stamp}`;
  let seq = 0;
  const name = () => `${tag}-${++seq}`;
  const feedUrl = () => `https://feeds.cisa.gov/${tag}/${++seq}.xml`;
  const users: Record<string, { id: string; jwt: string }> = {};

  const caller = callerFor(users, { clientIp: '198.51.100.51' });
  const send = (
    path: string,
    handler: Handler,
    as?: string,
    init: { method?: string; body?: unknown; params?: unknown } = {}
  ) =>
    caller(handler, init.method ?? 'GET', path, {
      ...(as ? { as } : {}),
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.params ? { params: init.params as Record<string, string> } : {}),
    });
  const get = (as?: string) => send('/api/admin/news-feeds', list.GET, as);
  const post = (body: unknown, as: string | null = 'super') =>
    send('/api/admin/news-feeds', list.POST, as ?? undefined, {
      method: 'POST',
      body,
    });
  const patch = (id: string, body: unknown, as: string | null = 'super') =>
    send(`/api/admin/news-feeds/${id}`, one.PATCH, as ?? undefined, {
      method: 'PATCH',
      body,
      params: { feedId: id },
    });
  const del = (id: string, as: string | null = 'super') =>
    send(`/api/admin/news-feeds/${id}`, one.DELETE, as ?? undefined, {
      method: 'DELETE',
      params: { feedId: id },
    });
  const register = async (extra: Record<string, unknown> = {}) => {
    const response = await post({
      name: name(),
      url: feedUrl(),
      termsAcknowledged: true,
      ...extra,
    });
    expect(response.status).toBe(201);
    return response.body.feed as { id: string; name: string; url: string };
  };
  const audits = (resourceId: string) =>
    db.auditLog.findMany({
      where: { resourceId },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const person = async (
      n: string,
      role: 'USER' | 'ADMIN' | 'SUPER_ADMIN'
    ) => {
      const user = await db.user.create({
        data: {
          email: `${n}-${stamp}@example.test`,
          passwordHash: 'x',
          name: n,
          role,
        },
      });
      users[n] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role }),
      };
    };
    await person('plain', 'USER');
    await person('gadmin', 'ADMIN');
    await person('super', 'SUPER_ADMIN');
    // demoted: the database says USER, the token still claims SUPER_ADMIN
    users['demoted'] = {
      id: users['plain']!.id,
      jwt: signAccessToken({
        sub: users['plain']!.id,
        email: `plain-${stamp}@example.test`,
        role: 'SUPER_ADMIN',
      }),
    };
    list = await import('@/app/api/admin/news-feeds/route');
    one = await import('@/app/api/admin/news-feeds/[feedId]/route');
  });

  beforeEach(() => {
    h.add.mockReset().mockResolvedValue({});
    h.redis.del.mockReset().mockResolvedValue(1);
    h.queueDown = false;
    vi.unstubAllEnvs();
    // a registration needs the operator's contact URL (U-5); the tests of its absence unset it
    vi.stubEnv('CEVIORA_CONTACT_URL', 'https://ops.example/contact');
  });

  afterAll(async () => {
    if (!db) return;
    const ids = (
      await db.securityNewsSource.findMany({
        where: {
          OR: [
            { name: { startsWith: tag } },
            { name: { in: SEED_NEWS_FEEDS.map(f => f.name) } },
          ],
        },
        select: { id: true },
      })
    ).map(s => s.id);
    await db.auditLog.deleteMany({ where: { resourceId: { in: ids } } });
    await db.securityNewsSource.deleteMany({ where: { id: { in: ids } } });
    await db.auditLog.deleteMany({ where: { userId: users['super']!.id } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  describe('authorization', () => {
    const someId = '00000000-0000-4000-8000-000000000001';
    const good = () => ({
      name: name(),
      url: feedUrl(),
      termsAcknowledged: true,
    });

    it('answers 401 without a token on every method', async () => {
      expect((await get()).status).toBe(401);
      expect((await post(good(), null)).status).toBe(401);
      expect((await patch(someId, { isActive: false }, null)).status).toBe(401);
      expect((await del(someId, null)).status).toBe(401);
    });

    it('answers 403 to a USER on every method', async () => {
      expect((await get('plain')).status).toBe(403);
      expect((await post(good(), 'plain')).status).toBe(403);
      expect((await patch(someId, { isActive: false }, 'plain')).status).toBe(
        403
      );
      expect((await del(someId, 'plain')).status).toBe(403);
    });

    it('lets an ADMIN read and nothing else', async () => {
      const feed = await register();
      expect((await get('gadmin')).status).toBe(200);
      expect((await post(good(), 'gadmin')).status).toBe(403);
      expect((await patch(feed.id, { isActive: false }, 'gadmin')).status).toBe(
        403
      );
      expect((await del(feed.id, 'gadmin')).status).toBe(403);
      // nothing changed
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: feed.id },
      });
      expect(row.isActive).toBe(true);
      expect(row.registeredAt).not.toBeNull();
    });

    it('lets a SUPER_ADMIN do all four', async () => {
      const feed = await register();
      expect((await get('super')).status).toBe(200);
      expect((await patch(feed.id, { isActive: false })).status).toBe(200);
      expect((await del(feed.id)).status).toBe(200);
    });

    it('uses the role in the database, not the one in the token', async () => {
      expect((await get('demoted')).status).toBe(403);
      expect((await post(good(), 'demoted')).status).toBe(403);
    });
  });

  describe('GET', () => {
    it('returns the mode, the allowed domains, the limit and only registered feeds, with a fixed set of keys', async () => {
      const feed = await register();
      const legacy = await db.securityNewsSource.create({
        data: {
          name: name(),
          type: 'RSS',
          url: 'https://legacy.example/feed',
          lastFetchStatus: 'error',
          lastFetchError: 'http-status:500',
        },
      });
      const response = await get('gadmin');
      expect(response.status).toBe(200);
      expect(Object.keys(response.body).sort()).toEqual([
        'allowedDomains',
        'crawl',
        'feeds',
        'limit',
      ]);
      expect(response.body.limit).toBe(30);
      expect(response.body.crawl.intervalMinutes).toBe(30);
      expect(response.body.crawl.contactConfigured).toBe(true);
      expect(response.body.crawl.userAgent).toMatch(/^Ceviora-RSS\//);
      expect(response.body.allowedDomains).toContain('cisa.gov');
      expect(response.body.allowedDomains).toContain(
        'feeds.feedburner.com/TheHackersNews'
      );
      // the news list only: not the general SSRF allowlist (code hosting, registries, nvd)
      for (const other of [
        'github.com',
        'pypi.org',
        'registry.npmjs.org',
        'nvd.nist.gov',
      ])
        expect(response.body.allowedDomains).not.toContain(other);
      const ids = response.body.feeds.map((f: { id: string }) => f.id);
      expect(ids).toContain(feed.id);
      expect(ids).not.toContain(legacy.id);
      for (const f of response.body.feeds)
        expect(Object.keys(f).sort()).toEqual(FEED_KEYS);
      const text = JSON.stringify(response.body);
      for (const secret of ['apiKey', 'settings', 'legacy.example'])
        expect(text).not.toContain(secret);
    });

    it.each([
      ['unset', ''],
      ['not https', 'http://ops.example/contact'],
      ['not a URL', 'ops'],
    ])(
      'says the contact is not configured when it is %s',
      async (_n, value) => {
        vi.stubEnv('CEVIORA_CONTACT_URL', value);
        const response = await get('gadmin');
        expect(response.body.crawl.contactConfigured).toBe(false);
        expect(response.body.crawl.userAgent).not.toContain('(+');
      }
    );

    it('answers a SUPER_ADMIN too', async () => {
      expect((await get('super')).status).toBe(200);
    });
  });

  describe('POST: the URL on a write', () => {
    const attack: Array<[string, string, string]> = [
      ['http', 'http://www.cisa.gov/feed.xml', 'scheme'],
      ['userinfo', 'https://user:pw@www.cisa.gov/feed.xml', 'credentials'],
      ['a port', 'https://www.cisa.gov:8443/feed.xml', 'port'],
      ['an IP literal', 'https://93.184.216.34/feed.xml', 'host-not-allowed'],
      [
        'the metadata address',
        'https://169.254.169.254/latest/meta-data',
        'blocked-host',
      ],
      [
        'an IPv4-mapped literal',
        'https://[::ffff:127.0.0.1]/feed.xml',
        'blocked-address',
      ],
      [
        'a host off the allowlist',
        'https://example.com/feed.xml',
        'host-not-allowed',
      ],
      [
        'a look-alike host',
        'https://evilcisa.gov/feed.xml',
        'host-not-allowed',
      ],
      ['a trailing dot', 'https://www.cisa.gov./feed.xml', 'host-not-allowed'],
      ['a name that is not a URL', 'cisa.gov/feed.xml', 'invalid-url'],
      [
        'a code hosting feed',
        'https://github.com/owner/repo/commits/main.atom',
        'host-not-allowed',
      ],
      [
        'another feedburner feed',
        'https://feeds.feedburner.com/SomeoneElse',
        'host-not-allowed',
      ],
    ];

    it.each(attack)(
      'refuses %s with a closed reason and writes nothing',
      async (_n, bad, reason) => {
        const n = name();
        const before = await db.auditLog.count({
          where: { action: 'news_feed.create' },
        });
        const response = await post({
          name: n,
          url: bad,
          termsAcknowledged: true,
        });
        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          error: 'URL not allowed',
          code: 'URL_NOT_ALLOWED',
          reason,
        });
        // not the host, not the address, not the URL
        expect(JSON.stringify(response.body)).not.toMatch(
          /example\.com|169\.254|93\.184|evilcisa|127\.0/
        );
        expect(await db.securityNewsSource.count({ where: { name: n } })).toBe(
          0
        );
        expect(
          await db.auditLog.count({ where: { action: 'news_feed.create' } })
        ).toBe(before);
        expect(h.add).not.toHaveBeenCalled();
      }
    );

    it('refuses a legacy row taken over with a URL that is not allowed, and leaves the row alone', async () => {
      const legacy = await db.securityNewsSource.create({
        data: {
          name: name(),
          type: 'RSS',
          url: 'https://legacy.example/f',
        },
      });
      const response = await post({
        name: legacy.name,
        url: 'https://example.com/feed.xml',
        termsAcknowledged: true,
      });
      expect(response.status).toBe(400);
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(row).toMatchObject({
        registeredAt: null,
        url: 'https://legacy.example/f',
      });
    });
  });

  describe('POST: the operator contact URL (U-5)', () => {
    const body = () => ({
      name: name(),
      url: feedUrl(),
      termsAcknowledged: true,
    });

    it.each([
      ['unset', ''],
      ['blank', '   '],
      ['http', 'http://ops.example/contact'],
      ['with credentials', 'https://u:p@ops.example/contact'],
      ['not a URL', 'ops'],
    ])(
      'answers 409 CONTACT_URL_REQUIRED when it is %s, and writes nothing',
      async (_n, value) => {
        vi.stubEnv('CEVIORA_CONTACT_URL', value);
        const input = body();
        const before = await db.auditLog.count({
          where: { userId: users['super']!.id, action: 'news_feed.create' },
        });
        const response = await post(input);
        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          error: 'Operator contact URL is not configured',
          code: 'CONTACT_URL_REQUIRED',
        });
        expect(
          await db.securityNewsSource.count({ where: { name: input.name } })
        ).toBe(0);
        expect(
          await db.auditLog.count({
            where: { userId: users['super']!.id, action: 'news_feed.create' },
          })
        ).toBe(before);
        expect(h.add).not.toHaveBeenCalled();
      }
    );

    it('registers once it is set (201)', async () => {
      vi.stubEnv('CEVIORA_CONTACT_URL', '');
      expect((await post(body())).status).toBe(409);
      vi.stubEnv('CEVIORA_CONTACT_URL', 'https://ops.example/contact');
      expect((await post(body())).status).toBe(201);
    });

    it('does not change who may ask: 401 without a token and 403 for ADMIN come first, a bad body is 400', async () => {
      vi.stubEnv('CEVIORA_CONTACT_URL', '');
      expect((await post(body(), null)).status).toBe(401);
      expect((await post(body(), 'gadmin')).status).toBe(403);
      expect((await post({ name: 'x' })).status).toBe(400);
    });

    it('does not stop a stop or an unregistration', async () => {
      const feed = await register();
      vi.stubEnv('CEVIORA_CONTACT_URL', '');
      expect((await patch(feed.id, { isActive: false })).status).toBe(200);
      expect((await del(feed.id)).status).toBe(200);
    });
  });

  describe('POST: registration', () => {
    it('registers a feed: 201, the keys, the row, an audit row and the first fetch for that feed', async () => {
      const n = name();
      const u = feedUrl();
      const response = await post({ name: n, url: u, termsAcknowledged: true });
      expect(response.status).toBe(201);
      expect(Object.keys(response.body)).toEqual(['feed']);
      expect(Object.keys(response.body.feed).sort()).toEqual(FEED_KEYS);
      expect(response.body.feed).toMatchObject({
        name: n,
        url: u,
        type: 'RSS',
        isActive: true,
        lastFetchStatus: null,
        lastFetchError: null,
      });
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { name: n },
      });
      expect(row.registeredAt).not.toBeNull();
      expect(row.id).toBe(response.body.feed.id);
      const [audit] = await audits(row.id);
      expect(audit).toMatchObject({
        action: 'news_feed.create',
        resource: 'security_news_source',
        userId: users['super']!.id,
      });
      expect(audit!.details).toEqual({
        name: n,
        url: u,
        adopted: false,
        termsAcknowledged: true,
        userAgent: expect.stringMatching(/^Ceviora-RSS\//),
        intervalMinutes: 30,
      });
      // a new row drops the validators a URL may have left behind
      expect(h.redis.del).toHaveBeenCalledTimes(1);
      expect(h.add).toHaveBeenCalledTimes(1);
      expect(h.add.mock.calls[0]![1]).toMatchObject({ feedId: row.id });
    });

    it('still answers 201 when the queue cannot be reached', async () => {
      h.queueDown = true;
      const response = await post({
        name: name(),
        url: feedUrl(),
        termsAcknowledged: true,
      });
      expect(response.status).toBe(201);
      expect(
        await db.securityNewsSource.count({
          where: { id: response.body.feed.id },
        })
      ).toBe(1);
    });

    it('still answers 201 when adding the job fails', async () => {
      h.add.mockRejectedValue(new Error('redis down'));
      const response = await post({
        name: name(),
        url: feedUrl(),
        termsAcknowledged: true,
      });
      expect(response.status).toBe(201);
    });

    it.each([
      [
        'termsAcknowledged missing',
        (b: Record<string, unknown>) => delete b['termsAcknowledged'],
      ],
      [
        'termsAcknowledged false',
        (b: Record<string, unknown>) => (b['termsAcknowledged'] = false),
      ],
      [
        'termsAcknowledged a string',
        (b: Record<string, unknown>) => (b['termsAcknowledged'] = 'true'),
      ],
      [
        'an extra key (apiKey)',
        (b: Record<string, unknown>) => (b['apiKey'] = 'x'),
      ],
      [
        'an extra key (settings)',
        (b: Record<string, unknown>) => (b['settings'] = {}),
      ],
      ['an empty name', (b: Record<string, unknown>) => (b['name'] = '  ')],
      [
        'a name with a control character',
        (b: Record<string, unknown>) => (b['name'] = 'a\u0000b'),
      ],
      [
        'a name over 100 characters',
        (b: Record<string, unknown>) => (b['name'] = 'a'.repeat(101)),
      ],
      ['a missing url', (b: Record<string, unknown>) => delete b['url']],
    ])('answers 400 for %s and writes nothing', async (_n, mutate) => {
      const body: Record<string, unknown> = {
        name: name(),
        url: feedUrl(),
        termsAcknowledged: true,
      };
      mutate(body);
      const before = await db.securityNewsSource.count();
      expect((await post(body)).status).toBe(400);
      expect(await db.securityNewsSource.count()).toBe(before);
    });

    it('answers 409 NAME_TAKEN for a registered name', async () => {
      const feed = await register();
      const response = await post({
        name: feed.name,
        url: feedUrl(),
        termsAcknowledged: true,
      });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('NAME_TAKEN');
    });

    it('answers 409 URL_TAKEN for a registered URL under another name', async () => {
      const feed = await register();
      const response = await post({
        name: name(),
        url: feed.url,
        termsAcknowledged: true,
      });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('URL_TAKEN');
    });

    it('lets a URL be registered again once its feed was unregistered', async () => {
      const feed = await register();
      expect((await del(feed.id)).status).toBe(200);
      const response = await post({
        name: name(),
        url: feed.url,
        termsAcknowledged: true,
      });
      expect(response.status).toBe(201);
    });

    it('answers 409 LIMIT_REACHED at 30 registered feeds, and registers one more after one is unregistered', async () => {
      const registered = await db.securityNewsSource.count({
        where: { registeredAt: { not: null } },
      });
      const filler = await Promise.all(
        Array.from({ length: Math.max(0, 30 - registered) }, () =>
          db.securityNewsSource.create({
            data: {
              name: name(),
              type: 'RSS',
              url: feedUrl(),
              registeredAt: new Date(),
            },
          })
        )
      );
      const refused = await post({
        name: name(),
        url: feedUrl(),
        termsAcknowledged: true,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('LIMIT_REACHED');
      expect(h.add).not.toHaveBeenCalled();

      expect(
        (
          await db.securityNewsSource.updateMany({
            where: { id: filler[0]!.id },
            data: { registeredAt: null },
          })
        ).count
      ).toBe(1);
      expect(
        (await post({ name: name(), url: feedUrl(), termsAcknowledged: true }))
          .status
      ).toBe(201);
      await db.securityNewsSource.updateMany({
        where: { id: { in: filler.map(f => f.id) } },
        data: { registeredAt: null },
      });
    });

    it('takes over a legacy row of the same name: URL checked again, fetch state cleared, registered and active', async () => {
      const legacy = await db.securityNewsSource.create({
        data: {
          name: name(),
          type: 'RSS',
          url: 'https://legacy.example/f',
          isActive: false,
          lastFetchedAt: new Date(0),
          lastSuccessAt: new Date(0),
          lastFetchStatus: 'ok',
          lastFetchError: 'timeout',
          lastItemCount: 9,
        },
      });
      const u = feedUrl();
      const response = await post({
        name: legacy.name,
        url: u,
        termsAcknowledged: true,
      });
      expect(response.status).toBe(201);
      expect(response.body.feed.id).toBe(legacy.id);
      expect(JSON.stringify(response.body)).not.toMatch(/legacy\.example/);
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(row).toMatchObject({
        url: u,
        type: 'RSS',
        isActive: true,
        lastFetchedAt: null,
        lastSuccessAt: null,
        lastFetchStatus: null,
        lastFetchError: null,
        lastItemCount: null,
      });
      expect(row.registeredAt).not.toBeNull();
      const [audit] = await audits(legacy.id);
      expect(audit!.details).toMatchObject({
        name: legacy.name,
        url: u,
        adopted: true,
        termsAcknowledged: true,
      });
      // the validators of the old URL and of the new one are dropped
      expect(h.redis.del).toHaveBeenCalledTimes(2);
    });

    it('keeps a concurrent pair of registrations of one URL to one', async () => {
      const u = feedUrl();
      const results = await Promise.all(
        [name(), name(), name()].map(n =>
          post({ name: n, url: u, termsAcknowledged: true })
        )
      );
      const statuses = results.map(r => r.status).sort();
      expect(statuses).toEqual([201, 409, 409]);
      expect(
        await db.securityNewsSource.count({
          where: { url: u, registeredAt: { not: null } },
        })
      ).toBe(1);
    });
  });

  describe('PATCH', () => {
    it('stops and starts a feed and audits the change', async () => {
      const feed = await register();
      const stopped = await patch(feed.id, { isActive: false });
      expect(stopped.status).toBe(200);
      expect(Object.keys(stopped.body.feed).sort()).toEqual(FEED_KEYS);
      expect(stopped.body.feed.isActive).toBe(false);
      expect(
        (await patch(feed.id, { isActive: true })).body.feed.isActive
      ).toBe(true);
      const updates = (await audits(feed.id)).filter(
        a => a.action === 'news_feed.update'
      );
      expect(updates).toHaveLength(2);
      expect(updates[0]!.details).toEqual({
        before: { name: feed.name, isActive: true },
        after: { name: feed.name, isActive: false },
      });
    });

    it('renames a feed, and answers 409 for a name that is taken', async () => {
      const a = await register();
      const b = await register();
      const n = name();
      expect((await patch(a.id, { name: n })).body.feed.name).toBe(n);
      const taken = await patch(a.id, { name: b.name });
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe('NAME_TAKEN');
    });

    it.each([
      ['a url', { url: 'https://www.cisa.gov/other.xml' }],
      ['an apiKey', { isActive: true, apiKey: 'x' }],
      ['nothing', {}],
      ['a non-boolean isActive', { isActive: 'no' }],
    ])('answers 400 for %s', async (_n, body) => {
      const feed = await register();
      expect((await patch(feed.id, body)).status).toBe(400);
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: feed.id },
      });
      expect(row.url).toBe(feed.url);
    });

    it('answers 404 for an unknown id, a malformed id and a legacy row', async () => {
      const legacy = await db.securityNewsSource.create({
        data: { name: name(), type: 'RSS', url: 'https://legacy.example/f' },
      });
      expect(
        (
          await patch('00000000-0000-4000-8000-0000000000ff', {
            isActive: false,
          })
        ).status
      ).toBe(404);
      expect((await patch('not-a-uuid', { isActive: false })).status).toBe(404);
      expect((await patch(legacy.id, { isActive: true })).status).toBe(404);
    });
  });

  describe('DELETE', () => {
    it('unregisters: the row and its articles stay, the validators go, the audit row is written', async () => {
      const feed = await register();
      const article = await db.securityNews.create({
        data: {
          sourceId: feed.id,
          externalId: 'g-keep',
          title: 'kept',
          publishedAt: new Date(),
        },
      });
      // the registration above already dropped the validators of its URL once
      h.redis.del.mockClear();
      const response = await del(feed.id);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: feed.id },
      });
      expect(row).toMatchObject({ registeredAt: null, isActive: false });
      expect(await db.securityNews.count({ where: { id: article.id } })).toBe(
        1
      );
      expect(h.redis.del).toHaveBeenCalledTimes(1);
      const deletes = (await audits(feed.id)).filter(
        a => a.action === 'news_feed.delete'
      );
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.details).toEqual({ name: feed.name, url: feed.url });
      // gone from the list, and a second DELETE is a 404
      const listed = (await get('super')).body.feeds.map(
        (f: { id: string }) => f.id
      );
      expect(listed).not.toContain(feed.id);
      expect((await del(feed.id)).status).toBe(404);
    });

    it('still unregisters when Redis is down', async () => {
      h.redis.del.mockRejectedValue(new Error('redis down'));
      const feed = await register();
      expect((await del(feed.id)).status).toBe(200);
    });

    it('answers 404 for a legacy row and a malformed id', async () => {
      const legacy = await db.securityNewsSource.create({
        data: { name: name(), type: 'RSS', url: 'https://legacy.example/f' },
      });
      expect((await del(legacy.id)).status).toBe(404);
      expect((await del('nope')).status).toBe(404);
    });
  });

  describe('a feed named or addressed like one of the seed list', () => {
    it('is an ordinary feed: it can be renamed, stopped and unregistered', async () => {
      const feed = SEED_NEWS_FEEDS[1]!;
      const row = await db.securityNewsSource.upsert({
        where: { name: feed.name },
        create: {
          name: feed.name,
          type: 'RSS',
          url: feed.url,
          registeredAt: new Date(),
        },
        update: {
          url: feed.url,
          type: 'RSS',
          registeredAt: new Date(),
          isActive: true,
        },
      });
      expect((await patch(row.id, { isActive: false })).status).toBe(200);
      expect((await patch(row.id, { name: name() })).status).toBe(200);
      expect((await del(row.id)).status).toBe(200);
    });

    it('is an ordinary feed when it was registered by hand under another name', async () => {
      const feed = SEED_NEWS_FEEDS[2]!;
      await db.securityNewsSource.deleteMany({ where: { name: feed.name } });
      const byHand = await register({ url: feed.url });
      expect((await del(byHand.id)).status).toBe(200);
    });
  });

  describe('the audit row is part of the transaction', () => {
    const noUser = {
      userId: 'no-such-user',
      ipAddress: '198.51.100.9',
      userAgent: null,
    };

    it('rolls a registration back when its audit row cannot be written', async () => {
      const { createFeed } = await import('@/app/lib/news/feeds');
      const n = name();
      await expect(
        db.$transaction(tx =>
          createFeed(tx, { name: n, url: feedUrl() }, noUser)
        )
      ).rejects.toThrow();
      expect(await db.securityNewsSource.count({ where: { name: n } })).toBe(0);
    });

    it('rolls a take-over back when its audit row cannot be written', async () => {
      const { createFeed } = await import('@/app/lib/news/feeds');
      const legacy = await db.securityNewsSource.create({
        data: {
          name: name(),
          type: 'RSS',
          url: 'https://legacy.example/f',
        },
      });
      await expect(
        db.$transaction(tx =>
          createFeed(tx, { name: legacy.name, url: feedUrl() }, noUser)
        )
      ).rejects.toThrow();
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(row).toMatchObject({
        registeredAt: null,
        url: 'https://legacy.example/f',
      });
    });

    it('rolls an update back when its audit row cannot be written', async () => {
      const { updateFeed } = await import('@/app/lib/news/feeds');
      const feed = await register();
      await expect(
        db.$transaction(tx =>
          updateFeed(tx, feed.id, { isActive: false }, noUser)
        )
      ).rejects.toThrow();
      expect(
        (
          await db.securityNewsSource.findUniqueOrThrow({
            where: { id: feed.id },
          })
        ).isActive
      ).toBe(true);
    });

    it('rolls an unregistration back when its audit row cannot be written', async () => {
      const { deleteFeed } = await import('@/app/lib/news/feeds');
      const feed = await register();
      await expect(
        db.$transaction(tx => deleteFeed(tx, feed.id, noUser))
      ).rejects.toThrow();
      const row = await db.securityNewsSource.findUniqueOrThrow({
        where: { id: feed.id },
      });
      expect(row.registeredAt).not.toBeNull();
      expect(row.isActive).toBe(true);
    });
  });
});

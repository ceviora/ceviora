// @vitest-environment node
/**
 * The read APIs behind the admin screens, against a real PostgreSQL: GET /api/admin/vendors (global SUPER_ADMIN only,
 * a Json column that does not parse comes back null) and GET /api/admin/osv-sync (global ADMIN and SUPER_ADMIN: order,
 * the limit of 20, the error cut at 200 characters, the freshness definition of ADR-0023).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/admin-screens.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('admin screens read APIs against PostgreSQL', () => {
  let db: PrismaClient;
  let adminVendors: { GET: Handler };
  let osvSync: { GET: Handler };
  let adminIncidents: { POST: Handler };

  const stamp = `${Date.now()}`;
  const eco = (n: string) => `it-${n}-${stamp}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamId: string;

  const caller = callerFor(users, { clientIp: '198.51.100.41' });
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
  const get = (path: string, handler: Handler, as?: string) =>
    send(path, handler, as);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });

    teamId = (
      await db.team.create({
        data: { name: `as-${stamp}`, slug: `as-${stamp}` },
      })
    ).id;

    const person = async (
      name: string,
      globalRole: 'USER' | 'ADMIN' | 'SUPER_ADMIN',
      inTeam = false
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
          role: globalRole,
        },
      });
      if (inTeam)
        await db.teamMember.create({
          data: { userId: user.id, teamId, role: 'OWNER' },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({
          sub: user.id,
          email: user.email,
          role: globalRole,
        }),
      };
    };
    await person('owner', 'USER', true);
    await person('gadmin', 'ADMIN', true);
    await person('super', 'SUPER_ADMIN');
    await person('plain', 'USER');
    // demoted: the database says USER, the token still claims SUPER_ADMIN (a token issued before the demotion)
    users['demoted'] = {
      id: users['plain']!.id,
      jwt: signAccessToken({
        sub: users['plain']!.id,
        email: `plain-${stamp}@example.test`,
        role: 'SUPER_ADMIN',
      }),
    };

    adminVendors = await import('@/app/api/admin/vendors/route');
    osvSync = await import('@/app/api/admin/osv-sync/route');
    adminIncidents = await import('@/app/api/admin/vendor-incidents/route');
  });

  afterAll(async () => {
    if (!db) return;
    await db.saasVendor.deleteMany({
      where: { slug: { startsWith: `as-${stamp}` } },
    });
    await db.osvSyncRun.deleteMany({
      where: { ecosystem: { endsWith: `-${stamp}` } },
    });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  describe('GET /api/admin/vendors', () => {
    beforeAll(async () => {
      await db.saasVendor.createMany({
        data: [
          {
            slug: `as-${stamp}-good`,
            displayName: 'AS Good',
            aliases: ['Good'],
            domains: ['good.example'],
            sources: [{ url: 'https://good.example/feed.xml', kind: 'rss' }],
            revokePlaybook: [
              { text: 'Rotate the keys', url: 'https://good.example/keys' },
            ],
          },
          {
            // a source off the vendor's domains, and a playbook step with an unknown key: both fail their schema
            slug: `as-${stamp}-bad`,
            displayName: 'AS Bad',
            aliases: ['Bad'],
            domains: ['bad.example'],
            sources: [{ url: 'https://evil.example/feed.xml', kind: 'rss' }],
            revokePlaybook: [{ text: 'x', token: 'secret' }],
          },
          {
            // a stored domain that is not a plain hostname: the lists that depend on it are null too
            slug: `as-${stamp}-baddom`,
            displayName: 'AS Bad Domain',
            aliases: ['Bad'],
            domains: ['not a host!'],
            sources: [{ url: 'https://good.example/feed.xml', kind: 'rss' }],
            revokePlaybook: [],
          },
        ],
      });
    });

    it('401 without a session', async () => {
      expect((await get('/api/admin/vendors', adminVendors.GET)).status).toBe(
        401
      );
    });

    it.each([['owner'], ['gadmin']])(
      '403 for %s (a team OWNER and a global ADMIN cannot read the editor view)',
      async who => {
        const res = await get('/api/admin/vendors', adminVendors.GET, who);
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('good.example');
      }
    );

    it('403 for a token issued before the user was demoted (the database role decides)', async () => {
      expect(
        (await get('/api/admin/vendors', adminVendors.GET, 'demoted')).status
      ).toBe(403);
    });

    it('200 for SUPER_ADMIN with every column an editor needs', async () => {
      const res = await get('/api/admin/vendors', adminVendors.GET, 'super');
      expect(res.status).toBe(200);
      const good = res.body.vendors.find(
        (v: any) => v.slug === `as-${stamp}-good`
      );
      expect(good).toEqual({
        id: expect.any(String),
        slug: `as-${stamp}-good`,
        displayName: 'AS Good',
        aliases: ['Good'],
        domains: ['good.example'],
        domainsValid: true,
        sources: [{ url: 'https://good.example/feed.xml', kind: 'rss' }],
        revokePlaybook: [
          { text: 'Rotate the keys', url: 'https://good.example/keys' },
        ],
        updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
    });

    it('fail-closed: a Json column that does not parse is null, the row is still listed', async () => {
      const res = await get('/api/admin/vendors', adminVendors.GET, 'super');
      const bad = res.body.vendors.find(
        (v: any) => v.slug === `as-${stamp}-bad`
      );
      expect(bad.sources).toBeNull();
      expect(bad.revokePlaybook).toBeNull();
      expect(bad.domains).toEqual(['bad.example']);
      expect(bad.domainsValid).toBe(true);
      const badDomain = res.body.vendors.find(
        (v: any) => v.slug === `as-${stamp}-baddom`
      );
      expect(badDomain.domainsValid).toBe(false);
      expect(badDomain.sources).toBeNull();
      expect(badDomain.revokePlaybook).toBeNull();
      expect(JSON.stringify(bad)).not.toContain('evil.example');
      expect(JSON.stringify(bad)).not.toContain('secret');
    });
  });

  describe('GET /api/admin/osv-sync', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 0, minutes));

    beforeAll(async () => {
      // The route lists the newest runs of the whole table: start from an empty table, as the other osv-sync suites do
      await db.osvSyncRun.deleteMany({});
      // npm: an old succeeded run, a newer succeeded run, a newer failed run with a long error, and a succeeded run
      // that never finished (it does not count for freshness)
      await db.osvSyncRun.createMany({
        data: [
          {
            ecosystem: eco('npm'),
            status: 'succeeded',
            startedAt: at(1),
            finishedAt: at(2),
            advisoryCount: 5,
          },
          {
            ecosystem: eco('npm'),
            status: 'succeeded',
            startedAt: at(10),
            finishedAt: at(11),
            advisoryCount: 7,
            skippedCount: 1,
            rematchedAt: at(12),
          },
          {
            ecosystem: eco('npm'),
            status: 'failed',
            startedAt: at(20),
            finishedAt: at(21),
            error: 'x'.repeat(900),
          },
          {
            ecosystem: eco('npm'),
            status: 'succeeded',
            startedAt: at(30),
            finishedAt: null,
          },
          // an ecosystem that never succeeded
          {
            ecosystem: eco('pypi'),
            status: 'failed',
            startedAt: at(5),
            finishedAt: at(6),
            error: `connect ECONNREFUSED 10.0.3.5:5432 ${'あ'.repeat(300)}`,
          },
        ],
      });
    });

    it('401 without a session', async () => {
      expect((await get('/api/admin/osv-sync', osvSync.GET)).status).toBe(401);
    });

    it('403 for a token issued before the user was demoted', async () => {
      expect(
        (await get('/api/admin/osv-sync', osvSync.GET, 'demoted')).status
      ).toBe(403);
    });

    it('403 for a team OWNER with no global role', async () => {
      expect(
        (await get('/api/admin/osv-sync', osvSync.GET, 'owner')).status
      ).toBe(403);
    });

    it.each([['gadmin'], ['super']])('200 for %s', async who => {
      const res = await get('/api/admin/osv-sync', osvSync.GET, who);
      expect(res.status).toBe(200);
    });

    it('lists runs newest first with the fields of the run', async () => {
      const res = await get('/api/admin/osv-sync', osvSync.GET, 'gadmin');
      const mine = res.body.runs.filter((r: any) =>
        r.ecosystem.endsWith(`-${stamp}`)
      );
      expect(mine.map((r: any) => r.startedAt)).toEqual(
        [30, 20, 10, 5, 1].map(m => at(m).toISOString())
      );
      const succeeded = mine.find(
        (r: any) => r.startedAt === at(10).toISOString()
      );
      expect(succeeded).toEqual({
        id: expect.any(String),
        ecosystem: eco('npm'),
        status: 'succeeded',
        startedAt: at(10).toISOString(),
        finishedAt: at(11).toISOString(),
        advisoryCount: 7,
        skippedCount: 1,
        error: null,
        errorRedacted: false,
        rematchedAt: at(12).toISOString(),
      });
      expect(mine[0].finishedAt).toBeNull();
    });

    it('shows only the texts the sync writes itself; any other error is withheld', async () => {
      const res = await get('/api/admin/osv-sync', osvSync.GET, 'super');
      // an exception message (a host and a port) never reaches the response
      expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res.body)).not.toContain('10.0.3.5');
      const redacted = res.body.runs.filter((r: any) => r.errorRedacted);
      expect(redacted.length).toBeGreaterThanOrEqual(2);
      for (const run of redacted) expect(run.error).toBeNull();
      // 900 x's and 300 Japanese characters are not known texts either
      expect(
        res.body.runs.find((r: any) => r.startedAt === at(20).toISOString())
          .errorRedacted
      ).toBe(true);
      expect(
        res.body.runs.find((r: any) => r.ecosystem === eco('pypi'))
          .errorRedacted
      ).toBe(true);
    });

    it('lets a known text through unchanged, and refuses a known text with something appended', async () => {
      const known = [
        'abandoned (worker stopped)',
        'run 3f2c9a0e-1b7d-4c55-9a77-0d6f6f0a1e11 in progress',
        '3 record(s) will be fetched again next run',
        'HTTP 503',
        'modified_id.csv: HTTP 502',
        'response larger than 1000000 bytes',
        'the index has no valid line',
        'the index has 3 unreadable line(s) out of 10',
        'index has 10 records, 2000 are stored: refusing a shrunken index',
      ];
      const ecosystem = eco('known');
      await db.osvSyncRun.createMany({
        data: [
          ...known.map((error, i) => ({
            ecosystem,
            status: 'failed',
            startedAt: new Date(Date.UTC(2026, 9, 1, 0, i)),
            finishedAt: new Date(Date.UTC(2026, 9, 1, 0, i, 5)),
            error,
          })),
          {
            ecosystem,
            status: 'failed',
            startedAt: new Date(Date.UTC(2026, 9, 2)),
            finishedAt: new Date(Date.UTC(2026, 9, 2, 0, 0, 5)),
            error: 'HTTP 503 from 10.0.3.5:5432',
          },
          {
            ecosystem,
            status: 'failed',
            startedAt: new Date(Date.UTC(2026, 9, 3)),
            finishedAt: new Date(Date.UTC(2026, 9, 3, 0, 0, 5)),
            error: 'connect ECONNREFUSED 10.0.3.5:5432',
          },
        ],
      });
      // the limit of 20 would hide them behind the newer runs: read the table through the function's own query
      const rows = await db.osvSyncRun.findMany({ where: { ecosystem } });
      const { publicSyncError } =
        await import('@/app/lib/supply-chain/osv-status');
      const shown = rows.map(r => publicSyncError(r.error));
      expect(
        shown
          .filter(r => r.error !== null)
          .map(r => r.error)
          .sort()
      ).toEqual([...known].sort());
      expect(shown.filter(r => r.redacted)).toHaveLength(2);
      await db.osvSyncRun.deleteMany({ where: { ecosystem } });
    });

    it('lists every ecosystem, run-less ones too, and judges stale by the CI limit', async () => {
      const ecosystem = eco('fresh');
      const now = Date.now();
      await db.osvSyncRun.create({
        data: {
          ecosystem,
          status: 'succeeded',
          startedAt: new Date(now - 60_000),
          finishedAt: new Date(now - 30_000),
        },
      });
      const res = await get('/api/admin/osv-sync', osvSync.GET, 'super');
      expect(res.body.staleAfterMs).toBe(2 * 60 * 60 * 1000);
      const by = Object.fromEntries(
        res.body.ecosystems.map((e: any) => [e.ecosystem, e])
      );
      expect(by[ecosystem].stale).toBe(false);
      // an old success and a never-succeeded ecosystem are stale
      expect(by[eco('npm')].stale).toBe(true);
      expect(by[eco('pypi')].stale).toBe(true);
      expect(by[eco('pypi')].dataSyncedAt).toBeNull();
      // 'npm' is the configured ecosystem: listed even if it has no run in this database
      expect(by['npm']).toBeDefined();
      await db.osvSyncRun.deleteMany({ where: { ecosystem } });
    });

    it('dataSyncedAt is the start of the latest succeeded, finished run; null when none', async () => {
      const res = await get('/api/admin/osv-sync', osvSync.GET, 'super');
      const byName = Object.fromEntries(
        res.body.ecosystems.map((e: any) => [e.ecosystem, e.dataSyncedAt])
      );
      // not the failed run (20), not the unfinished succeeded run (30)
      expect(byName[eco('npm')]).toBe(at(10).toISOString());
      expect(byName[eco('pypi')]).toBeNull();
    });

    it('returns at most 20 runs', async () => {
      // Far in the future: the 20 newest runs of the table must be these, whatever else other tests left behind
      await db.osvSyncRun.createMany({
        data: Array.from({ length: 25 }, (_, i) => ({
          ecosystem: eco('many'),
          status: 'skipped',
          startedAt: new Date(Date.UTC(2100, 0, 1, 0, i)),
          finishedAt: new Date(Date.UTC(2100, 0, 1, 0, i, 30)),
        })),
      });
      const res = await get('/api/admin/osv-sync', osvSync.GET, 'super');
      expect(res.body.runs).toHaveLength(20);
      expect(res.body.runs.every((r: any) => r.ecosystem === eco('many'))).toBe(
        true
      );
    });
  });

  describe('POST /api/admin/vendor-incidents: willNotify', () => {
    const vendorSlug = () => `as-${stamp}-inc`;
    let vendorId: string;
    beforeAll(async () => {
      vendorId = (
        await db.saasVendor.create({
          data: {
            slug: vendorSlug(),
            displayName: 'AS Incident',
            aliases: ['Inc'],
            domains: ['inc.example'],
          },
        })
      ).id;
    });
    afterAll(async () => {
      await db.vendorIncident.deleteMany({ where: { vendorId } });
      await db.auditLog.deleteMany({ where: { userId: users['super']!.id } });
    });

    const register = (publishedAt: Date, as = 'super') =>
      send('/api/admin/vendor-incidents', adminIncidents.POST, as, {
        method: 'POST',
        body: {
          vendorId,
          title: `T ${publishedAt.toISOString()}`,
          sourceUrl: 'https://news.example/post',
          publishedAt: publishedAt.toISOString(),
          confidence: 'suspected',
        },
      });
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

    it('true within 14 days, false before that and for a future date (the notice job skips both)', async () => {
      const recent = await register(daysAgo(1));
      expect(recent.status).toBe(201);
      expect(recent.body.willNotify).toBe(true);
      expect(recent.body.incident.id).toEqual(expect.any(String));
      expect((await register(daysAgo(13))).body.willNotify).toBe(true);
      const old = await register(daysAgo(15));
      expect(old.status).toBe(201);
      expect(old.body.willNotify).toBe(false);
      expect(
        (await register(new Date(Date.now() + 86_400_000))).body.willNotify
      ).toBe(false);
    });

    it('401 / 403 are unchanged', async () => {
      expect((await register(daysAgo(1), 'owner')).status).toBe(403);
      expect((await register(daysAgo(1), 'gadmin')).status).toBe(403);
    });
  });
});

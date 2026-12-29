// @vitest-environment node
/**
 * SaaS vendor inventory API against a real PostgreSQL (ADR-0024 pillar 2): authentication (user JWT only), the team
 * boundary (404 for non-members and other teams), the catalog's global SUPER_ADMIN rule, the re-add upsert, the
 * acknowledge IDOR, strict Json columns, and audit records. The rate limit is vendors-rate-limit.db.test.ts.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/vendors.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
/** Code points that must not survive into stored text (written this way so the file holds none of them). */
const chr = (...codes: number[]) => String.fromCharCode(...codes);

type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

describe.skipIf(!url)('vendor inventory API against PostgreSQL', () => {
  let db: PrismaClient;
  let catalog: { GET: Handler };
  let teamVendors: { GET: Handler; POST: Handler };
  let teamVendor: { DELETE: Handler };
  let incidents: { GET: Handler };
  let acknowledge: { PATCH: Handler };
  let adminVendors: { POST: Handler; PATCH: Handler };
  let adminIncidents: { POST: Handler };

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamA: string;
  let teamB: string;
  let vendorId: string;
  let vendor2Id: string;
  let incidentId: string;
  let noticeA: string;
  let noticeB: string;

  const call = callerFor(users, { clientIp: '198.51.100.40' });

  const listInventory = (as: string, team = teamA) =>
    call(teamVendors.GET, 'GET', `/api/teams/${team}/vendors`, {
      as,
      params: { teamId: team },
    });
  const add = (as: string, team = teamA, id = vendorId) =>
    call(teamVendors.POST, 'POST', `/api/teams/${team}/vendors`, {
      as,
      params: { teamId: team },
      body: { vendorId: id },
    });
  const remove = (as: string, team = teamA, id = vendorId) =>
    call(teamVendor.DELETE, 'DELETE', `/api/teams/${team}/vendors/${id}`, {
      as,
      params: { teamId: team, vendorId: id },
    });
  const ack = (as: string, team: string, notice: string) =>
    call(
      acknowledge.PATCH,
      'PATCH',
      `/api/teams/${team}/vendor-incidents/${notice}/acknowledge`,
      { as, params: { teamId: team, noticeId: notice } }
    );
  const newVendorBody = (over: Record<string, unknown> = {}) => ({
    slug: `vend-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
    displayName: 'Acme Cloud',
    aliases: ['Acme'],
    domains: ['acme.example'],
    sources: [{ url: 'https://acme.example/feed.xml', kind: 'rss' }],
    revokePlaybook: [
      { text: 'Rotate the API keys', url: 'https://acme.example/keys' },
    ],
    ...over,
  });
  const audits = (action: string) =>
    db.auditLog.findMany({ where: { action, userId: users['super']!.id } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });

    teamA = (
      await db.team.create({
        data: { name: `vi-a-${stamp}`, slug: `vi-a-${stamp}` },
      })
    ).id;
    teamB = (
      await db.team.create({
        data: { name: `vi-b-${stamp}`, slug: `vi-b-${stamp}` },
      })
    ).id;

    const person = async (
      name: string,
      team: string | null,
      role: Role,
      globalRole: 'USER' | 'ADMIN' | 'SUPER_ADMIN' = 'USER',
      leftAt: Date | null = null
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
          role: globalRole,
        },
      });
      if (team)
        await db.teamMember.create({
          data: { userId: user.id, teamId: team, role, leftAt },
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
    await person('owner', teamA, 'OWNER');
    await person('tadmin', teamA, 'ADMIN');
    await person('member', teamA, 'MEMBER');
    await person('viewer', teamA, 'VIEWER');
    await person('left', teamA, 'OWNER', 'USER', new Date());
    await person('ownerB', teamB, 'OWNER');
    await person('noteam', null, 'MEMBER');
    await person('gadmin', teamA, 'OWNER', 'ADMIN');
    await person('super', null, 'MEMBER', 'SUPER_ADMIN');

    catalog = await import('@/app/api/vendors/route');
    teamVendors = await import('@/app/api/teams/[teamId]/vendors/route');
    teamVendor =
      await import('@/app/api/teams/[teamId]/vendors/[vendorId]/route');
    incidents = await import('@/app/api/teams/[teamId]/vendor-incidents/route');
    acknowledge =
      await import('@/app/api/teams/[teamId]/vendor-incidents/[noticeId]/acknowledge/route');
    adminVendors = await import('@/app/api/admin/vendors/route');
    adminIncidents = await import('@/app/api/admin/vendor-incidents/route');

    const created = await call(
      adminVendors.POST,
      'POST',
      '/api/admin/vendors',
      {
        as: 'super',
        body: newVendorBody(),
      }
    );
    vendorId = created.body.vendor.id;
    vendor2Id = (
      await call(adminVendors.POST, 'POST', '/api/admin/vendors', {
        as: 'super',
        body: newVendorBody({ displayName: 'Zeta' }),
      })
    ).body.vendor.id;

    incidentId = (
      await db.vendorIncident.create({
        data: {
          vendorId,
          sourceKind: 'vendor_official',
          sourceKey: `k-${stamp}`,
          sourceUrl: 'https://status.acme.example/incident/1',
          title: 'Key leak',
          publishedAt: new Date('2026-11-01T00:00:00Z'),
          confidence: 'confirmed',
        },
      })
    ).id;
    noticeA = (
      await db.teamIncidentNotice.create({
        data: { teamId: teamA, incidentId },
      })
    ).id;
    noticeB = (
      await db.teamIncidentNotice.create({
        data: { teamId: teamB, incidentId },
      })
    ).id;
  });

  afterAll(async () => {
    if (!db) return;
    const ids = Object.values(users).map(u => u.id);
    await db.auditLog.deleteMany({ where: { userId: { in: ids } } });
    await db.vendorIncident.deleteMany({
      where: {
        vendor: { slug: { startsWith: `vend-${stamp}` } },
      },
    });
    await db.vendorIncident.deleteMany({ where: { id: incidentId } });
    await db.team.deleteMany({
      where: {
        OR: [
          { id: { in: [teamA, teamB] } },
          { slug: { startsWith: `vi-c-${stamp}` } },
        ],
      },
    });
    await db.saasVendor.deleteMany({
      where: { slug: { startsWith: `vend-${stamp}` } },
    });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });

  describe('authentication', () => {
    const routes: [string, (bearer?: string) => Promise<{ status: number }>][] =
      [
        [
          'GET /api/vendors',
          b => call(catalog.GET, 'GET', '/x', { bearer: b }),
        ],
        [
          'GET team vendors',
          b =>
            call(teamVendors.GET, 'GET', '/x', {
              bearer: b,
              params: { teamId: teamA },
            }),
        ],
        [
          'POST team vendors',
          b =>
            call(teamVendors.POST, 'POST', '/x', {
              bearer: b,
              params: { teamId: teamA },
              body: { vendorId },
            }),
        ],
        [
          'DELETE team vendor',
          b =>
            call(teamVendor.DELETE, 'DELETE', '/x', {
              bearer: b,
              params: { teamId: teamA, vendorId },
            }),
        ],
        [
          'GET incidents',
          b =>
            call(incidents.GET, 'GET', '/x', {
              bearer: b,
              params: { teamId: teamA },
            }),
        ],
        [
          'PATCH acknowledge',
          b =>
            call(acknowledge.PATCH, 'PATCH', '/x', {
              bearer: b,
              params: { teamId: teamA, noticeId: noticeA },
            }),
        ],
        [
          'POST admin vendors',
          b =>
            call(adminVendors.POST, 'POST', '/x', {
              bearer: b,
              body: newVendorBody(),
            }),
        ],
        [
          'PATCH admin vendors',
          b =>
            call(adminVendors.PATCH, 'PATCH', '/x', {
              bearer: b,
              body: { vendorId, displayName: 'x' },
            }),
        ],
        [
          'POST admin incidents',
          b => call(adminIncidents.POST, 'POST', '/x', { bearer: b, body: {} }),
        ],
      ];
    it.each(routes)('%s: no JWT is 401', async (_n, run) => {
      expect((await run()).status).toBe(401);
    });
    it.each(routes)('%s: a project token is 401', async (_n, run) => {
      expect((await run(generateProjectToken().token)).status).toBe(401);
    });
  });

  describe('GET /api/vendors', () => {
    it('lists the catalog for a member of a team, without sources', async () => {
      const r = await call(catalog.GET, 'GET', '/api/vendors', {
        as: 'viewer',
      });
      expect(r.status).toBe(200);
      const v = r.body.vendors.find((x: any) => x.id === vendorId);
      expect(v).toMatchObject({
        displayName: 'Acme Cloud',
        aliases: ['Acme'],
        domains: ['acme.example'],
        revokePlaybook: [
          { text: 'Rotate the API keys', url: 'https://acme.example/keys' },
        ],
      });
      expect(JSON.stringify(r.body)).not.toContain('sources');
      expect(JSON.stringify(r.body)).not.toContain('feed.xml');
    });

    it('is 404 for a user without a team and for a member who left', async () => {
      for (const as of ['noteam', 'left'])
        expect(
          (await call(catalog.GET, 'GET', '/api/vendors', { as })).status
        ).toBe(404);
    });

    it('does not return a playbook that fails its schema (fail-closed)', async () => {
      const bad = await db.saasVendor.create({
        data: {
          slug: `vend-${stamp}-bad`,
          displayName: 'Bad',
          domains: ['bad.example'],
          revokePlaybook: [
            { text: 'x', url: 'https://evil.example/p' },
            { text: 'javascript', url: 'javascript:alert(1)' },
          ],
        },
      });
      const r = await call(catalog.GET, 'GET', '/api/vendors', { as: 'owner' });
      expect(
        r.body.vendors.find((x: any) => x.id === bad.id).revokePlaybook
      ).toEqual([]);
    });
  });

  describe('team inventory', () => {
    it('members of any role can read; non-members and other teams get 404', async () => {
      for (const as of ['owner', 'tadmin', 'member', 'viewer'])
        expect((await listInventory(as)).status).toBe(200);
      for (const as of ['ownerB', 'noteam', 'left', 'super'])
        expect((await listInventory(as)).status).toBe(404);
      expect((await listInventory('owner', crypto.randomUUID())).status).toBe(
        404
      );
      expect((await listInventory('owner', 'not-a-uuid')).status).toBe(404);
    });

    it('only OWNER / ADMIN can add and remove; the others get the same 404', async () => {
      for (const as of ['member', 'viewer', 'left', 'ownerB', 'noteam']) {
        expect((await add(as)).status).toBe(404);
        expect((await remove(as)).status).toBe(404);
      }
      expect(await db.teamVendor.count({ where: { teamId: teamA } })).toBe(0);
    });

    it('adds, lists, removes (soft) and restores with an upsert', async () => {
      expect((await add('owner')).status).toBe(201);
      let r = await listInventory('member');
      expect(r.body.vendors.map((v: any) => v.vendor.id)).toEqual([vendorId]);
      expect(r.body.role).toBe('MEMBER');

      expect((await remove('tadmin')).status).toBe(200);
      const row = await db.teamVendor.findFirstOrThrow({
        where: { teamId: teamA, vendorId },
      });
      expect(row.deletedAt).not.toBeNull();
      expect((await listInventory('owner')).body.vendors).toEqual([]);
      // removing again: nothing to remove
      expect((await remove('owner')).status).toBe(404);

      // CRO-3: adding it back is not a unique violation; the same row is restored
      expect((await add('tadmin')).status).toBe(201);
      const back = await db.teamVendor.findMany({
        where: { teamId: teamA, vendorId },
      });
      expect(back).toHaveLength(1);
      expect(back[0]!.id).toBe(row.id);
      expect(back[0]!.deletedAt).toBeNull();
      expect(back[0]!.addedById).toBe(users['tadmin']!.id);
      r = await listInventory('owner');
      expect(r.body.vendors).toHaveLength(1);
      // adding twice is idempotent
      expect((await add('owner')).status).toBe(201);
      expect(
        await db.teamVendor.count({ where: { teamId: teamA, vendorId } })
      ).toBe(1);
    });

    it('adding a vendor that is already in the inventory changes nothing and is not audited', async () => {
      const where = { teamId: teamA, vendorId };
      const before = await db.teamVendor.findFirstOrThrow({ where });
      const auditBefore = await db.auditLog.count({
        where: {
          action: 'vendor.team.add',
          resourceId: `${teamA}:${vendorId}`,
        },
      });
      expect((await add('tadmin')).status).toBe(201);
      const after = await db.teamVendor.findFirstOrThrow({ where });
      expect(after.addedById).toBe(before.addedById);
      expect(after.createdAt).toEqual(before.createdAt);
      expect(
        await db.auditLog.count({
          where: {
            action: 'vendor.team.add',
            resourceId: `${teamA}:${vendorId}`,
          },
        })
      ).toBe(auditBefore);
    });

    it('a restore starts the row again: createdAt is the day it was added back', async () => {
      const where = { teamId: teamA, vendorId: vendor2Id };
      expect((await add('owner', teamA, vendor2Id)).status).toBe(201);
      const first = await db.teamVendor.findFirstOrThrow({ where });
      await db.teamVendor.update({
        where: { id: first.id },
        data: { createdAt: new Date('2020-01-01T00:00:00Z') },
      });
      expect((await remove('owner', teamA, vendor2Id)).status).toBe(200);
      expect((await add('owner', teamA, vendor2Id)).status).toBe(201);
      const again = await db.teamVendor.findFirstOrThrow({ where });
      expect(again.id).toBe(first.id);
      expect(again.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
      await remove('owner', teamA, vendor2Id);
    });

    it('rejects an unknown vendor (404), an invalid body (400) and unknown keys (400)', async () => {
      expect((await add('owner', teamA, crypto.randomUUID())).status).toBe(404);
      const bad = await call(teamVendors.POST, 'POST', '/x', {
        as: 'owner',
        params: { teamId: teamA },
        body: { vendorId, extra: 1 },
      });
      expect(bad.status).toBe(400);
      const notUuid = await call(teamVendors.POST, 'POST', '/x', {
        as: 'owner',
        params: { teamId: teamA },
        body: { vendorId: 'x' },
      });
      expect(notUuid.status).toBe(400);
    });

    it('a global ADMIN who is not a manager of the team gets no extra power', async () => {
      // gadmin is OWNER of team A here, so it can; the global role gives nothing for team B
      expect((await add('gadmin', teamB)).status).toBe(404);
    });

    it('writes audit records with the actor', async () => {
      const rows = await db.auditLog.findMany({
        where: {
          action: { in: ['vendor.team.add', 'vendor.team.remove'] },
          resourceId: `${teamA}:${vendorId}`,
        },
      });
      const byAction = {
        'vendor.team.add': rows.find(
          r => r.action === 'vendor.team.add' && r.userId === users['owner']!.id
        ),
        'vendor.team.remove': rows.find(r => r.action === 'vendor.team.remove'),
      };
      expect(byAction['vendor.team.add']).toMatchObject({
        userId: users['owner']!.id,
        resource: 'team_vendor',
        details: { teamId: teamA, vendorId },
      });
      expect(byAction['vendor.team.remove']).toMatchObject({
        userId: users['tadmin']!.id,
        details: { teamId: teamA, vendorId },
      });
    });
  });

  describe('incidents and acknowledge', () => {
    const listIncidents = (as: string, team = teamA) =>
      call(incidents.GET, 'GET', `/api/teams/${team}/vendor-incidents`, {
        as,
        params: { teamId: team },
      });

    it('members see the incidents of their vendors with their own notice', async () => {
      const r = await listIncidents('viewer');
      expect(r.status).toBe(200);
      expect(r.body.incidents).toHaveLength(1);
      expect(r.body.incidents[0]).toMatchObject({
        title: 'Key leak',
        confidence: 'confirmed',
        sourceUrl: 'https://status.acme.example/incident/1',
        notice: { id: noticeA, acknowledgedAt: null },
      });
      expect(JSON.stringify(r.body)).not.toContain(noticeB);
    });

    it('non-members and members who left get 404', async () => {
      for (const as of ['ownerB', 'noteam', 'left'])
        expect((await listIncidents(as)).status).toBe(404);
    });

    it('acknowledge: another team notice is 404 and stays untouched (IDOR)', async () => {
      expect((await ack('owner', teamA, noticeB)).status).toBe(404);
      // a member of team B cannot use team A's notice through team A either
      expect((await ack('ownerB', teamA, noticeA)).status).toBe(404);
      expect((await ack('ownerB', teamB, noticeA)).status).toBe(404);
      for (const id of [noticeA, noticeB])
        expect(
          (await db.teamIncidentNotice.findUniqueOrThrow({ where: { id } }))
            .acknowledgedAt
        ).toBeNull();
    });

    it('acknowledge: not a member / left is 404; the acknowledger is the active caller', async () => {
      for (const as of ['noteam', 'left'])
        expect((await ack(as, teamA, noticeA)).status).toBe(404);
      expect((await ack('viewer', teamA, noticeA)).status).toBe(200);
      const row = await db.teamIncidentNotice.findUniqueOrThrow({
        where: { id: noticeA },
      });
      expect(row.acknowledgedById).toBe(users['viewer']!.id);
      expect(row.acknowledgedAt).not.toBeNull();
      // again: ok, and the first acknowledger is kept
      expect((await ack('owner', teamA, noticeA)).status).toBe(200);
      expect(
        (
          await db.teamIncidentNotice.findUniqueOrThrow({
            where: { id: noticeA },
          })
        ).acknowledgedById
      ).toBe(users['viewer']!.id);
      expect((await ack('owner', teamA, 'not-a-uuid')).status).toBe(404);
    });
  });

  describe('catalog writes (global SUPER_ADMIN only)', () => {
    it.each(['owner', 'tadmin', 'gadmin', 'member', 'noteam'])(
      '%s gets 403 on every catalog write and nothing is written',
      async as => {
        const before = await db.saasVendor.count();
        const create = await call(adminVendors.POST, 'POST', '/x', {
          as,
          body: newVendorBody(),
        });
        const patch = await call(adminVendors.PATCH, 'PATCH', '/x', {
          as,
          body: { vendorId, displayName: 'Hijacked' },
        });
        const incident = await call(adminIncidents.POST, 'POST', '/x', {
          as,
          body: {
            vendorId,
            title: 't',
            sourceUrl: 'https://acme.example/i',
            publishedAt: new Date().toISOString(),
            confidence: 'suspected',
          },
        });
        expect([create.status, patch.status, incident.status]).toEqual([
          403, 403, 403,
        ]);
        expect(await db.saasVendor.count()).toBe(before);
        expect(
          (await db.saasVendor.findUniqueOrThrow({ where: { id: vendorId } }))
            .displayName
        ).toBe('Acme Cloud');
      }
    );

    it('SUPER_ADMIN creates, updates, and the writes are audited', async () => {
      const body = newVendorBody();
      const created = await call(adminVendors.POST, 'POST', '/x', {
        as: 'super',
        body,
      });
      expect(created.status).toBe(201);
      expect(created.body.vendor.sources).toBeUndefined();
      const dup = await call(adminVendors.POST, 'POST', '/x', {
        as: 'super',
        body,
      });
      expect(dup.status).toBe(409);

      const patched = await call(adminVendors.PATCH, 'PATCH', '/x', {
        as: 'super',
        body: { vendorId: created.body.vendor.id, displayName: 'Renamed' },
      });
      expect(patched.status).toBe(200);
      expect(patched.body.vendor.displayName).toBe('Renamed');
      expect(
        (
          await call(adminVendors.PATCH, 'PATCH', '/x', {
            as: 'super',
            body: { vendorId: crypto.randomUUID(), displayName: 'x' },
          })
        ).status
      ).toBe(404);

      expect((await audits('vendor.catalog.create')).length).toBeGreaterThan(2);
      const upd = await audits('vendor.catalog.update');
      expect(upd.at(-1)?.resourceId).toBe(created.body.vendor.id);
      expect(upd.at(-1)?.details).toMatchObject({ fields: ['displayName'] });
    });

    it('a vendor created through the API is one the incident job loads (writer and reader agree)', async () => {
      const body = newVendorBody();
      const created = await call(adminVendors.POST, 'POST', '/x', {
        as: 'super',
        body,
      });
      expect(created.status).toBe(201);
      const { loadVendors } = await import('@/app/lib/vendors/incidents');
      const loaded = (await loadVendors(db)).find(
        v => v.id === created.body.vendor.id
      );
      expect(loaded).toMatchObject({
        slug: body.slug,
        domains: ['acme.example'],
        aliases: ['Acme'],
        sources: [{ url: 'https://acme.example/feed.xml', kind: 'rss' }],
      });
    });

    it('SEC-3: a patch without sources is refused while the stored sources do not parse', async () => {
      const row = await db.saasVendor.create({
        data: {
          slug: `vend-${stamp}-badsrc`,
          displayName: 'Bad sources',
          aliases: ['Bad'],
          domains: ['acme.example'],
          sources: [{ url: 'http://acme.example/f.xml', kind: 'rss' }],
        },
      });
      const rename = await call(adminVendors.PATCH, 'PATCH', '/x', {
        as: 'super',
        body: { vendorId: row.id, displayName: 'Renamed' },
      });
      expect(rename.status).toBe(400);
      expect(
        (await db.saasVendor.findUniqueOrThrow({ where: { id: row.id } }))
          .displayName
      ).toBe('Bad sources');
      const fixed = await call(adminVendors.PATCH, 'PATCH', '/x', {
        as: 'super',
        body: {
          vendorId: row.id,
          displayName: 'Renamed',
          sources: [{ url: 'https://acme.example/f.xml', kind: 'rss' }],
        },
      });
      expect(fixed.status).toBe(200);
    });

    it('a patch that moves domains away from the stored urls is refused', async () => {
      const r = await call(adminVendors.PATCH, 'PATCH', '/x', {
        as: 'super',
        body: { vendorId: vendor2Id, domains: ['other.example'] },
      });
      expect(r.status).toBe(400);
      expect(
        (await db.saasVendor.findUniqueOrThrow({ where: { id: vendor2Id } }))
          .domains
      ).toEqual(['acme.example']);
    });

    // The schema tables are unit tests (tests/unit/vendors/schemas.test.ts); these three prove the route refuses
    // and stores nothing
    it.each([
      [
        'an http url',
        { sources: [{ url: 'http://status.acme.example/f', kind: 'rss' }] },
      ],
      [
        'a host outside domains',
        { sources: [{ url: 'https://evil.example/f', kind: 'rss' }] },
      ],
      [
        'an unknown source key',
        {
          sources: [
            { url: 'https://acme.example/f', kind: 'rss', headers: { a: 'b' } },
          ],
        },
      ],
    ])('rejects %s (400, nothing stored)', async (_n, over) => {
      const body = newVendorBody(over);
      const r = await call(adminVendors.POST, 'POST', '/x', {
        as: 'super',
        body,
      });
      expect(r.status).toBe(400);
      expect(await db.saasVendor.count({ where: { slug: body.slug } })).toBe(0);
    });

    it('concurrent patches cannot leave urls outside domains (the row is locked)', async () => {
      const made = await call(adminVendors.POST, 'POST', '/x', {
        as: 'super',
        body: newVendorBody({ domains: ['acme.example', 'other.example'] }),
      });
      const id = made.body.vendor.id;
      // Each is valid against the stored row on its own. Without the lock both validate the old row and the second
      // commit leaves a source on a domain the first one removed.
      for (let round = 0; round < 5; round++) {
        await call(adminVendors.PATCH, 'PATCH', '/x', {
          as: 'super',
          body: {
            vendorId: id,
            domains: ['acme.example', 'other.example'],
            sources: [{ url: 'https://acme.example/f.xml', kind: 'rss' }],
          },
        });
        const [a, b] = await Promise.all([
          call(adminVendors.PATCH, 'PATCH', '/x', {
            as: 'super',
            body: {
              vendorId: id,
              domains: ['other.example'],
              sources: [{ url: 'https://other.example/f.xml', kind: 'rss' }],
              revokePlaybook: [],
            },
          }),
          call(adminVendors.PATCH, 'PATCH', '/x', {
            as: 'super',
            body: {
              vendorId: id,
              sources: [{ url: 'https://acme.example/g.xml', kind: 'rss' }],
            },
          }),
        ]);
        expect([a.status, b.status].every(c => c === 200 || c === 400)).toBe(
          true
        );
        const row = await db.saasVendor.findUniqueOrThrow({ where: { id } });
        for (const src of row.sources as { url: string }[]) {
          const h = new URL(src.url).hostname;
          expect(row.domains.some(d => h === d || h.endsWith(`.${d}`))).toBe(
            true
          );
        }
      }
    });
  });

  describe('manual incidents', () => {
    const incidentBody = (over: Record<string, unknown> = {}) => ({
      vendorId,
      title: 'Reported breach',
      sourceUrl: 'https://acme.example/news/1',
      publishedAt: '2026-11-10T00:00:00.000Z',
      confidence: 'suspected',
      ...over,
    });
    const post = (body: unknown) =>
      call(adminIncidents.POST, 'POST', '/x', { as: 'super', body });

    it('registers a suspected incident and audits it', async () => {
      const r = await post(incidentBody());
      expect(r.status).toBe(201);
      const row = await db.vendorIncident.findUniqueOrThrow({
        where: { id: r.body.incident.id },
      });
      expect(row).toMatchObject({
        sourceKind: 'manual',
        confidence: 'suspected',
        title: 'Reported breach',
      });
      const logs = (await audits('vendor.incident.create')).filter(
        l => l.resourceId === row.id
      );
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        userId: users['super']!.id,
        resource: 'vendor_incident',
        details: { incidentId: row.id, vendorId, confidence: 'suspected' },
      });
    });

    it('refuses confirmed with 422 and stores nothing', async () => {
      const before = await db.vendorIncident.count();
      const r = await post(incidentBody({ confidence: 'confirmed' }));
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('CONFIRMED_NOT_ALLOWED');
      expect(await db.vendorIncident.count()).toBe(before);
    });

    it('an unknown vendor is 404', async () => {
      expect(
        (await post(incidentBody({ vendorId: crypto.randomUUID() }))).status
      ).toBe(404);
    });
  });

  describe('incident list scope, order and limit', () => {
    const at = (day: number) => new Date(Date.UTC(2026, 9, day));
    let teamC: string;
    let kept: string;
    let removedWithNotice: string;
    let removedNoNotice: string;
    let otherTeam: string;

    const mkVendor = (name: string) =>
      db.saasVendor.create({
        data: { slug: `vend-${stamp}-${name}`, displayName: name },
      });
    const mkIncident = (vendor: string, key: string, day: number, extra = {}) =>
      db.vendorIncident.create({
        data: {
          vendorId: vendor,
          sourceKind: 'vendor_official',
          sourceKey: `${key}-${stamp}`,
          sourceUrl: 'https://example.com/x',
          title: key,
          publishedAt: at(day),
          confidence: 'confirmed',
          ...extra,
        },
      });

    beforeAll(async () => {
      teamC = (
        await db.team.create({
          data: { name: `vi-c-${stamp}`, slug: `vi-c-${stamp}` },
        })
      ).id;
      const user = await db.user.create({
        data: { email: `scope-${stamp}@example.test`, passwordHash: 'x' },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: teamC, role: 'MEMBER' },
      });
      users['scope'] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
      const x = await mkVendor('keptv');
      const y = await mkVendor('removedv');
      const z = await mkVendor('otherteamv');
      kept = x.id;
      await db.teamVendor.create({ data: { teamId: teamC, vendorId: x.id } });
      await db.teamVendor.create({
        data: { teamId: teamC, vendorId: y.id, deletedAt: new Date() },
      });
      await db.teamVendor.create({ data: { teamId: teamB, vendorId: z.id } });
      // order: newest first, ties by id
      await mkIncident(x.id, 'old', 1);
      await mkIncident(x.id, 'new', 20);
      await mkIncident(x.id, 'mid', 10);
      removedWithNotice = (await mkIncident(y.id, 'rm-notice', 5)).id;
      removedNoNotice = (await mkIncident(y.id, 'rm-none', 6)).id;
      otherTeam = (await mkIncident(z.id, 'other', 7)).id;
      await db.teamIncidentNotice.create({
        data: { teamId: teamC, incidentId: removedWithNotice },
      });
    });

    const list = () =>
      call(incidents.GET, 'GET', `/api/teams/${teamC}/vendor-incidents`, {
        as: 'scope',
        params: { teamId: teamC },
      });

    it('lists the incidents of active vendors, newest first', async () => {
      const titles = (await list()).body.incidents.map((i: any) => i.title);
      expect(titles.slice(0, 2)).toEqual(['new', 'mid']);
      expect(titles).toContain('old');
    });

    it('a removed vendor still shows an incident the team has a notice for (a)', async () => {
      const ids = (await list()).body.incidents.map((i: any) => i.id);
      expect(ids).toContain(removedWithNotice);
    });

    it('a removed vendor does not show an incident without a notice (b)', async () => {
      const ids = (await list()).body.incidents.map((i: any) => i.id);
      expect(ids).not.toContain(removedNoNotice);
    });

    it("another team's vendor incidents are not listed (c)", async () => {
      const ids = (await list()).body.incidents.map((i: any) => i.id);
      expect(ids).not.toContain(otherTeam);
    });

    it('returns at most 100, still newest first', async () => {
      await db.vendorIncident.createMany({
        data: Array.from({ length: 105 }, (_, i) => ({
          vendorId: kept,
          sourceKind: 'vendor_official' as const,
          sourceKey: `bulk-${i}-${stamp}`,
          sourceUrl: 'https://example.com/x',
          title: `bulk-${i}`,
          publishedAt: new Date(Date.UTC(2026, 10, 1, 0, i)),
          confidence: 'suspected' as const,
        })),
      });
      const rows = (await list()).body.incidents;
      expect(rows).toHaveLength(100);
      const times = rows.map((r: any) => Date.parse(r.publishedAt));
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(rows[0].title).toBe('bulk-104');
      // the oldest ones are the ones cut
      expect(rows.map((r: any) => r.title)).not.toContain('old');
    });
  });
});

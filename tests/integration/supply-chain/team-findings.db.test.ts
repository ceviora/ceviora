// @vitest-environment node
/**
 * The inbox APIs against a real PostgreSQL:
 * - GET /api/teams/[teamId]/findings (ADR-0023 pillar 1): authentication (user JWT only), the team boundary (404 for
 *   non-members, members who left and other teams), what is listed (open findings and resolved malicious ones not
 *   acknowledged, live projects only, unacknowledged and malicious first, the limit) and the counts;
 * - PATCH /api/teams/[teamId]/findings/[findingId]/acknowledge: team boundary, malicious only, audit record;
 * - GET /api/teams/[teamId]/vendor-incidents?state=open: open notices whatever their age.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { randomUUID } from 'node:crypto';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

describe.skipIf(!url)('inbox APIs against PostgreSQL', () => {
  let db: PrismaClient;
  let findingsRoute: { GET: Handler };
  let ackRoute: { PATCH: Handler };
  let incidentsRoute: { GET: Handler };
  let limit: number;

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string; email: string }> = {};
  const teams: Record<string, string> = {};
  const projects: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const advisories: string[] = [];
  let vendorId: string;

  const caller = callerFor(users, { clientIp: '198.51.100.41' });
  // The tests compare `{ status, body }` as a whole, so the shared helper's headers are left out
  const call = async (
    handler: Handler,
    method: string,
    path: string,
    params: Record<string, string>,
    options: { as?: string; bearer?: string } = {}
  ) => {
    const { status, body } = await caller(handler, method, path, {
      ...options,
      params,
    });
    return { status, body };
  };
  const list = (
    team: string,
    options: { as?: string; bearer?: string; query?: string } = {}
  ) =>
    call(
      findingsRoute.GET,
      'GET',
      `/api/teams/${team}/findings${options.query ? `?${options.query}` : ''}`,
      { teamId: team },
      options
    );
  const ack = (team: string, findingId: string, as?: string) =>
    call(
      ackRoute.PATCH,
      'PATCH',
      `/api/teams/${team}/findings/${findingId}/acknowledge`,
      { teamId: team, findingId },
      as ? { as } : {}
    );
  const openIncidents = (team: string, as: string, state = 'open') =>
    call(
      incidentsRoute.GET,
      'GET',
      `/api/teams/${team}/vendor-incidents?state=${state}`,
      { teamId: team },
      { as }
    );

  const advisory = async (
    id: string,
    over: { isMalicious?: boolean; withdrawn?: Date | null } = {}
  ) => {
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious: over.isMalicious ?? false,
        withdrawn: over.withdrawn ?? null,
        aliases: [`CVE-2026-${id.slice(-4)}`],
        summary: `summary of ${id}`,
        raw: {},
      },
    });
    advisories.push(id);
    return id;
  };

  const finding = async (
    key: string,
    project: string,
    advisoryId: string,
    over: Record<string, unknown> = {}
  ) => {
    ids[key] = (
      await db.projectFinding.create({
        data: {
          projectId: project,
          advisoryId,
          ecosystem: 'npm',
          name: key,
          version: '1.0.0',
          ...over,
        } as never,
      })
    ).id;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    findingsRoute = await import('@/app/api/teams/[teamId]/findings/route');
    ackRoute =
      await import('@/app/api/teams/[teamId]/findings/[findingId]/acknowledge/route');
    incidentsRoute =
      await import('@/app/api/teams/[teamId]/vendor-incidents/route');
    limit = (await import('@/app/lib/supply-chain/team-findings'))
      .FINDING_LIMIT;

    for (const name of ['a', 'b', 'c']) {
      teams[name] = (
        await db.team.create({
          data: { name: `tf-${name}-${stamp}`, slug: `tf-${name}-${stamp}` },
        })
      ).id;
    }
    const person = async (
      name: string,
      team: string | null,
      role: Role,
      leftAt: Date | null = null
    ) => {
      const email = `tf-${name}-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', name },
      });
      if (team)
        await db.teamMember.create({
          data: { userId: user.id, teamId: team, role, leftAt },
        });
      users[name] = {
        id: user.id,
        email,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
    };
    await person('owner', teams['a']!, 'OWNER');
    await person('viewer', teams['a']!, 'VIEWER');
    await person('left', teams['a']!, 'MEMBER', new Date());
    await person('ownerB', teams['b']!, 'OWNER');
    await person('noteam', null, 'MEMBER');
    await person('ownerC', teams['c']!, 'OWNER');

    const project = async (key: string, team: string, deleted = false) => {
      projects[key] = (
        await db.supplyChainProject.create({
          data: {
            teamId: team,
            name: `Project ${key}`,
            slug: `p-${key}-${stamp}`,
            deletedAt: deleted ? new Date() : null,
          },
        })
      ).id;
    };
    await project('a1', teams['a']!);
    await project('a2', teams['a']!, true);
    await project('b1', teams['b']!);
    await project('c1', teams['c']!);

    const vuln = await advisory(`GHSA-tf-${stamp}-v001`);
    const mal = await advisory(`MAL-tf-${stamp}-m002`, { isMalicious: true });
    const gone = await advisory(`GHSA-tf-${stamp}-w003`, {
      withdrawn: new Date('2026-11-05T00:00:00Z'),
    });
    const goneMal = await advisory(`MAL-tf-${stamp}-w004`, {
      isMalicious: true,
      withdrawn: new Date('2026-11-05T00:00:00Z'),
    });

    const a1 = projects['a1']!;
    await finding('old-vuln', a1, vuln, {
      openedAt: new Date('2026-11-01T00:00:00Z'),
    });
    await finding('new-vuln', a1, vuln, {
      openedAt: new Date('2026-11-10T00:00:00Z'),
    });
    await finding('evil', a1, mal, {
      isMalicious: true,
      openedAt: new Date('2026-10-01T00:00:00Z'),
    });
    await finding('evil-removed', a1, mal, {
      isMalicious: true,
      resolvedAt: new Date(),
    });
    await finding('evil-done', a1, mal, {
      isMalicious: true,
      resolvedAt: new Date(),
      acknowledgedAt: new Date(),
    });
    await finding('withdrawn-one', a1, gone);
    await finding('withdrawn-mal', a1, goneMal, { isMalicious: true });
    await finding('resolved', a1, vuln, { resolvedAt: new Date() });
    await finding('deleted-project', projects['a2']!, vuln);
    await finding('team-b', projects['b1']!, mal, { isMalicious: true });

    await db.projectFinding.createMany({
      data: Array.from({ length: limit + 1 }, (_, i) => ({
        projectId: projects['c1']!,
        advisoryId: vuln,
        ecosystem: 'npm',
        name: `bulk-${i}`,
        version: '1.0.0',
      })),
    });

    vendorId = (
      await db.saasVendor.create({
        data: {
          slug: `tf-v-${stamp}`,
          displayName: 'Acme',
          aliases: ['Acme'],
          domains: ['acme.example'],
        },
      })
    ).id;
    const incident = async (key: string, publishedAt: Date) =>
      (
        await db.vendorIncident.create({
          data: {
            vendorId,
            sourceKind: 'vendor_official',
            sourceKey: `${key}-${stamp}`,
            sourceUrl: 'https://status.acme.example/x',
            title: key,
            publishedAt,
            confidence: 'confirmed',
          },
        })
      ).id;
    // 1 old open notice under 101 newer acknowledged ones: the open one must not be pushed out (TPA-1)
    const old = await incident('old-open', new Date('2026-01-01T00:00:00Z'));
    await db.teamIncidentNotice.create({
      data: { teamId: teams['a']!, incidentId: old },
    });
    for (let i = 0; i < 101; i++) {
      const id = await incident(
        `newer-${i}`,
        new Date(Date.UTC(2026, 10, 1, 0, i))
      );
      await db.teamIncidentNotice.create({
        data: {
          teamId: teams['a']!,
          incidentId: id,
          acknowledgedAt: new Date(),
        },
      });
    }
    // another team's open notice for the same incident
    await db.teamIncidentNotice.create({
      data: { teamId: teams['b']!, incidentId: old },
    });
  });

  afterAll(async () => {
    if (!db) return;
    const userIds = Object.values(users).map(u => u.id);
    await db.auditLog.deleteMany({ where: { userId: { in: userIds } } });
    await db.team.deleteMany({ where: { id: { in: Object.values(teams) } } });
    await db.vendorIncident.deleteMany({ where: { vendorId } });
    await db.saasVendor.deleteMany({ where: { id: vendorId } });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisories } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  describe('authentication', () => {
    it('no JWT is 401 (list and acknowledge)', async () => {
      expect((await list(teams['a']!)).status).toBe(401);
      expect((await ack(teams['a']!, ids['evil']!)).status).toBe(401);
    });
    it('a project token is 401', async () => {
      expect(
        (await list(teams['a']!, { bearer: generateProjectToken().token }))
          .status
      ).toBe(401);
    });
  });

  describe('team boundary', () => {
    it.each(['owner', 'viewer'])('%s of the team can read', async who => {
      expect((await list(teams['a']!, { as: who })).status).toBe(200);
    });

    it.each(['left', 'ownerB', 'noteam'])(
      '%s gets 404 for team A',
      async who => {
        const res = await list(teams['a']!, { as: who });
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('old-vuln');
      }
    );

    it('an unknown or malformed team id is 404', async () => {
      expect(
        (
          await list('00000000-0000-4000-8000-000000000000', {
            as: 'owner',
          })
        ).status
      ).toBe(404);
      expect((await list('not-an-id', { as: 'owner' })).status).toBe(404);
    });
  });

  describe('listed findings', () => {
    it('open ones and resolved malicious ones not acknowledged, of live projects of the team, malicious first then newest', async () => {
      const { body } = await list(teams['a']!, { as: 'viewer' });
      const names: string[] = body.findings.map(
        (f: { name: string }) => f.name
      );
      expect(names.slice(0, 2).sort()).toEqual(['evil', 'evil-removed']);
      expect(names.indexOf('new-vuln')).toBeLessThan(names.indexOf('old-vuln'));
      for (const hidden of [
        'resolved',
        'evil-done',
        'deleted-project',
        'team-b',
      ])
        expect(names).not.toContain(hidden);
      expect(body.truncated).toBe(false);
      expect(body.limit).toBe(limit);
    });

    it('counts what needs action: malicious not acknowledged (open or removed), open vulnerable, never withdrawn', async () => {
      const { body } = await list(teams['a']!, { as: 'owner' });
      expect(body.counts).toEqual({ malicious: 2, vulnerable: 2 });
    });

    it('carries the project and the advisory, and says when the advisory was withdrawn', async () => {
      const { body } = await list(teams['a']!, { as: 'owner' });
      const byName = (n: string) =>
        body.findings.find((f: { name: string }) => f.name === n);
      expect(byName('evil')).toMatchObject({
        isMalicious: true,
        resolvedAt: null,
        acknowledgedAt: null,
        project: { id: projects['a1'], name: 'Project a1' },
        advisory: { withdrawn: false },
      });
      expect(byName('evil-removed').resolvedAt).not.toBeNull();
      expect(byName('withdrawn-one').advisory.withdrawn).toBe(true);
      expect(byName('evil')).not.toHaveProperty('advisory.raw');
      expect(byName('evil')).not.toHaveProperty('advisory.aliases');
    });

    it('stops at the limit and says so, with the full counts', async () => {
      const { body } = await list(teams['c']!, { as: 'ownerC' });
      expect(body.findings).toHaveLength(limit);
      expect(body.truncated).toBe(true);
      expect(body.nextCursor).toEqual(expect.any(String));
      expect(body.counts).toEqual({ malicious: 0, vulnerable: limit + 1 });
    });
  });

  describe('paging (TPA-6)', () => {
    type Row = {
      id: string;
      rank: number;
      at: number;
      projectId: string;
    };
    const rows: Row[] = [];
    const expected = (projectId?: string) =>
      rows
        .filter(r => !projectId || r.projectId === projectId)
        .sort(
          (a, b) => a.rank - b.rank || b.at - a.at || (a.id < b.id ? -1 : 1)
        )
        .map(r => r.id);
    const walk = async (query: string, as = 'ownerD') => {
      const pages: any[] = [];
      let cursor: string | null = null;
      do {
        const res = await list(teams['d']!, {
          as,
          query: [query, cursor && `cursor=${cursor}`]
            .filter(Boolean)
            .join('&'),
        });
        expect(res.status).toBe(200);
        pages.push(res.body);
        cursor = res.body.nextCursor;
      } while (cursor);
      return pages;
    };
    const ids_ = (pages: any[]) =>
      pages.flatMap(p => p.findings.map((f: { id: string }) => f.id));

    beforeAll(async () => {
      teams['d'] = (
        await db.team.create({
          data: { name: `tf-d-${stamp}`, slug: `tf-d-${stamp}` },
        })
      ).id;
      const email = `tf-ownerD-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', name: 'ownerD' },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: teams['d']!, role: 'OWNER' },
      });
      users['ownerD'] = {
        id: user.id,
        email,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
      for (const k of ['d1', 'd2'])
        projects[k] = (
          await db.supplyChainProject.create({
            data: {
              teamId: teams['d']!,
              name: `Project ${k}`,
              slug: `p-${k}-${stamp}`,
            },
          })
        ).id;
      const vuln = await advisory(`GHSA-pg-${stamp}-v001`);
      const mal = await advisory(`MAL-pg-${stamp}-m002`, { isMalicious: true });
      const gone = await advisory(`GHSA-pg-${stamp}-w003`, {
        withdrawn: new Date('2026-11-05T00:00:00Z'),
      });
      // 250 findings of every rank; only 5 distinct openedAt, so most rows tie on it and the id decides
      const kinds = [
        { n: 100, project: 'd1', adv: vuln, rank: 1, over: {} },
        {
          n: 60,
          project: 'd1',
          adv: mal,
          rank: 0,
          over: { isMalicious: true },
        },
        {
          n: 30,
          project: 'd1',
          adv: mal,
          rank: 0,
          over: { isMalicious: true, resolvedAt: new Date() },
        },
        { n: 20, project: 'd1', adv: gone, rank: 3, over: {} },
        { n: 40, project: 'd2', adv: vuln, rank: 1, over: {} },
      ];
      const data = kinds.flatMap((k, ki) =>
        Array.from({ length: k.n }, (_, i) => {
          const id = randomUUID();
          const at = Date.UTC(2026, 10, 1 + (i % 5));
          rows.push({ id, rank: k.rank, at, projectId: projects[k.project]! });
          return {
            id,
            projectId: projects[k.project]!,
            advisoryId: k.adv,
            ecosystem: 'npm',
            name: `pg-${ki}-${i}`,
            version: '1.0.0',
            openedAt: new Date(at),
            ...k.over,
          };
        })
      );
      await db.projectFinding.createMany({ data });
    });

    it('250 findings are two pages by default (200 + 50): no duplicate, none missing, the inbox order', async () => {
      expect(rows).toHaveLength(250);
      const pages = await walk('');
      expect(pages.map(p => p.findings.length)).toEqual([200, 50]);
      expect(pages.map(p => p.truncated)).toEqual([true, false]);
      expect(pages.map(p => p.nextCursor !== null)).toEqual([true, false]);
      expect(ids_(pages)).toEqual(expected());
      expect(new Set(ids_(pages)).size).toBe(250);
    });

    it.each([1, 7, 100, 199, 200])(
      'limit=%i walks the same list (ties on openedAt, ranks crossing page edges)',
      async n => {
        const pages = await walk(`limit=${n}`);
        expect(pages).toHaveLength(Math.ceil(250 / n));
        expect(pages.every(p => p.findings.length <= n)).toBe(true);
        expect(pages.at(-1).nextCursor).toBeNull();
        expect(ids_(pages)).toEqual(expected());
      }
    );

    it('the full counts come with every page (not the page size)', async () => {
      const pages = await walk('limit=100');
      for (const p of pages)
        expect(p.counts).toEqual({ malicious: 90, vulnerable: 140 });
    });

    it('a finding acknowledged between two pages does not shift the next page', async () => {
      const first = await list(teams['d']!, {
        as: 'ownerD',
        query: 'limit=50',
      });
      const resolved = first.body.findings.find(
        (f: { resolvedAt: string | null }) => f.resolvedAt
      );
      expect(resolved).toBeDefined();
      await ack(teams['d']!, resolved.id, 'ownerD');
      const second = await list(teams['d']!, {
        as: 'ownerD',
        query: `limit=50&cursor=${first.body.nextCursor}`,
      });
      const want = expected().filter(id => id !== resolved.id);
      const at = want.indexOf(first.body.findings.at(-1).id) + 1;
      expect(second.body.findings.map((f: { id: string }) => f.id)).toEqual(
        want.slice(at, at + 50)
      );
      // put it back: the rest of the tests walk the full list
      await db.projectFinding.update({
        where: { id: resolved.id },
        data: { acknowledgedAt: null, acknowledgedById: null },
      });
    });

    it('projectId narrows the list and the counts to that project', async () => {
      const pages = await walk(`projectId=${projects['d2']}`);
      expect(ids_(pages)).toEqual(expected(projects['d2']));
      expect(ids_(pages)).toHaveLength(40);
      expect(pages[0].counts).toEqual({ malicious: 0, vulnerable: 40 });
    });

    it('projectId of another team, a deleted project or an unknown one is 404 (same as a missing team)', async () => {
      for (const id of [
        projects['a1']!,
        projects['a2']!,
        '00000000-0000-4000-8000-000000000000',
      ]) {
        const res = await list(teams['d']!, {
          as: 'ownerD',
          query: `projectId=${id}`,
        });
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('old-vuln');
      }
    });

    it('a non-member gets 404 whatever the query', async () => {
      const res = await list(teams['d']!, {
        as: 'ownerB',
        query: `projectId=${projects['d1']}`,
      });
      expect(res.status).toBe(404);
    });

    it("a cursor of another team gives that team's own next page only (the cursor holds a position, not data)", async () => {
      const mine = await list(teams['c']!, { as: 'ownerC', query: 'limit=5' });
      const res = await list(teams['a']!, {
        as: 'owner',
        query: `cursor=${mine.body.nextCursor}`,
      });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('bulk-');
    });

    it.each([
      ['not base64', 'cursor=!!!'],
      [
        'base64 of text',
        `cursor=${Buffer.from('hello').toString('base64url')}`,
      ],
      [
        'wrong shape',
        `cursor=${Buffer.from(JSON.stringify({ r: 9, o: 'x', i: 'y' })).toString('base64url')}`,
      ],
      [
        'extra key',
        `cursor=${Buffer.from(
          JSON.stringify({
            r: 0,
            o: '2026-11-01T00:00:00.000Z',
            i: randomUUID(),
            x: 1,
          })
        ).toString('base64url')}`,
      ],
      ['empty cursor', 'cursor='],
      ['limit 0', 'limit=0'],
      ['limit 201', 'limit=201'],
      ['limit not a number', 'limit=abc'],
      ['limit negative', 'limit=-1'],
      ['limit decimal', 'limit=1.5'],
      ['projectId not a uuid', 'projectId=nope'],
    ])('%s is 400', async (_name, query) => {
      const res = await list(teams['d']!, { as: 'ownerD', query });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid request' });
    });
  });

  describe('withdrawn advisories withdrawn on different days (CRO-1)', () => {
    it('limit=1,2,3 walks every finding in the inbox order, whatever the withdrawal dates', async () => {
      teams['e'] = (
        await db.team.create({
          data: { name: `tf-e-${stamp}`, slug: `tf-e-${stamp}` },
        })
      ).id;
      const email = `tf-ownerE-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', name: 'ownerE' },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: teams['e']!, role: 'OWNER' },
      });
      users['ownerE'] = {
        id: user.id,
        email,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
      const project = (
        await db.supplyChainProject.create({
          data: {
            teamId: teams['e']!,
            name: 'Project e',
            slug: `p-e-${stamp}`,
          },
        })
      ).id;
      const early = await advisory(`MAL-we-${stamp}-e001`, {
        isMalicious: true,
        withdrawn: new Date('2026-11-01T00:00:00Z'),
      });
      const early2 = await advisory(`MAL-we-${stamp}-e002`, {
        isMalicious: true,
        withdrawn: new Date('2026-11-02T00:00:00Z'),
      });
      const late = await advisory(`MAL-we-${stamp}-l003`, {
        isMalicious: true,
        withdrawn: new Date('2026-11-09T00:00:00Z'),
      });
      const vuln = await advisory(`GHSA-we-${stamp}-v004`, {
        withdrawn: new Date('2026-11-05T00:00:00Z'),
      });
      const plain = await advisory(`GHSA-we-${stamp}-p005`);
      const add = (
        key: string,
        adv: string,
        openedAt: string,
        over: Record<string, unknown>
      ) =>
        finding(key, project, adv, { openedAt: new Date(openedAt), ...over });
      const resolved = { isMalicious: true, resolvedAt: new Date() };
      await add('r1-plain', plain, '2026-10-05T00:00:00Z', {});
      await add('r2-early-old', early, '2026-10-01T00:00:00Z', resolved);
      await add('r2-early-old2', early2, '2026-10-02T00:00:00Z', resolved);
      await add('r2-late-new', late, '2026-10-20T00:00:00Z', resolved);
      await add('r2-open', late, '2026-10-10T00:00:00Z', {
        isMalicious: true,
      });
      await add('r3-vuln', vuln, '2026-10-30T00:00:00Z', {});
      // not withdrawn first, then withdrawn malicious, then withdrawn vulnerable; newest first within a rank
      const order = [
        'r1-plain',
        'r2-late-new',
        'r2-open',
        'r2-early-old2',
        'r2-early-old',
        'r3-vuln',
      ];
      for (const n of [1, 2, 3]) {
        const names: string[] = [];
        let cursor: string | null = null;
        do {
          const res = await list(teams['e']!, {
            as: 'ownerE',
            query: `limit=${n}${cursor ? `&cursor=${cursor}` : ''}`,
          });
          expect(res.status).toBe(200);
          names.push(...res.body.findings.map((f: { name: string }) => f.name));
          cursor = res.body.nextCursor;
        } while (cursor);
        expect(names).toEqual(order);
      }
    });
  });

  describe('acknowledge', () => {
    it('another team, a member who left and a stranger get 404, and nothing changes', async () => {
      for (const who of ['ownerB', 'left', 'noteam'])
        expect((await ack(teams['a']!, ids['evil']!, who)).status).toBe(404);
      // a finding of team B through team A's path
      expect((await ack(teams['a']!, ids['team-b']!, 'owner')).status).toBe(
        404
      );
      expect(
        await db.projectFinding.count({
          where: {
            id: { in: [ids['evil']!, ids['team-b']!] },
            acknowledgedAt: { not: null },
          },
        })
      ).toBe(0);
    });

    it('a malicious finding still installed is a 409 and stays unacknowledged (ADR-0023 §5)', async () => {
      const res = await ack(teams['a']!, ids['evil']!, 'owner');
      expect(res).toEqual({
        status: 409,
        body: { error: 'Conflict', code: 'STILL_INSTALLED' },
      });
      expect(
        (
          await db.projectFinding.findUniqueOrThrow({
            where: { id: ids['evil']! },
          })
        ).acknowledgedAt
      ).toBeNull();
    });

    it('a vulnerable finding is not acknowledged by hand (404)', async () => {
      expect((await ack(teams['a']!, ids['new-vuln']!, 'owner')).status).toBe(
        404
      );
    });

    it('a member acknowledges a malicious finding: recorded with the actor and audited; again keeps the first', async () => {
      const first = await ack(teams['a']!, ids['evil-removed']!, 'viewer');
      expect(first).toEqual({ status: 200, body: { acknowledged: true } });
      expect(JSON.stringify(first.body)).not.toContain('@example.test');
      const row = await db.projectFinding.findUniqueOrThrow({
        where: { id: ids['evil-removed']! },
      });
      expect(row.acknowledgedById).toBe(users['viewer']!.id);
      expect(row.acknowledgedAt).not.toBeNull();

      expect(
        (await ack(teams['a']!, ids['evil-removed']!, 'owner')).status
      ).toBe(200);
      const again = await db.projectFinding.findUniqueOrThrow({
        where: { id: ids['evil-removed']! },
      });
      expect(again.acknowledgedById).toBe(users['viewer']!.id);
      expect(
        await db.auditLog.count({
          where: {
            action: 'supply_chain.finding.acknowledge',
            resourceId: ids['evil-removed']!,
          },
        })
      ).toBe(1);

      // acknowledged and removed: it leaves the list and the count
      const { body } = await list(teams['a']!, { as: 'owner' });
      expect(body.findings.map((f: { name: string }) => f.name)).not.toContain(
        'evil-removed'
      );
      expect(body.counts.malicious).toBe(1);
    });
  });

  describe('open vendor incidents', () => {
    it('lists an old open notice under 101 newer acknowledged ones', async () => {
      const { status, body } = await openIncidents(teams['a']!, 'viewer');
      expect(status).toBe(200);
      expect(body.incidents.map((i: { title: string }) => i.title)).toEqual([
        'old-open',
      ]);
      expect(body.incidents[0].notice.acknowledgedAt).toBeNull();
      expect(body.truncated).toBe(false);
    });

    it('another team sees only its own notice; non-members get 404; an unknown state is 400', async () => {
      const b = await openIncidents(teams['b']!, 'ownerB');
      expect(b.body.incidents).toHaveLength(1);
      expect(b.body.incidents[0].notice.id).not.toBe(
        (await openIncidents(teams['a']!, 'owner')).body.incidents[0].notice.id
      );
      expect((await openIncidents(teams['a']!, 'ownerB')).status).toBe(404);
      expect((await openIncidents(teams['a']!, 'owner', 'all')).status).toBe(
        400
      );
    });
  });
});

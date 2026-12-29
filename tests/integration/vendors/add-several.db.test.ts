// @vitest-environment node
/**
 * POST /api/teams/[teamId]/vendors with `vendorIds`, against a real PostgreSQL: who may, all or none, what is audited,
 * and two requests at the same time.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/add-several.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['VENDOR_IT_DATABASE_URL'];

describe.skipIf(!url)('adding several vendors at once', () => {
  let db: PrismaClient;
  let route: { GET: Handler; POST: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamId: string;
  let ids: string[];
  const call = callerFor(users, { clientIp: '198.51.100.77' });
  const add = (body: unknown, as = 'owner') =>
    call(route.POST, 'POST', `/api/teams/${teamId}/vendors`, {
      as,
      params: { teamId },
      body,
    });
  const inUse = async () =>
    (await db.teamVendor.findMany({ where: { teamId, deletedAt: null } })).map(
      r => r.vendorId
    );
  const audits = () =>
    db.auditLog.findMany({
      where: {
        action: 'vendor.team.add',
        resourceId: { startsWith: `${teamId}:` },
      },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    vi.stubEnv('RATE_LIMIT_ENABLED', 'false');
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 5 });
    route = await import('@/app/api/teams/[teamId]/vendors/route');
    teamId = (
      await db.team.create({
        data: { name: `several-${stamp}`, slug: `several-${stamp}` },
      })
    ).id;
    for (const [name, role] of [
      ['owner', 'OWNER'],
      ['admin', 'ADMIN'],
      ['member', 'MEMBER'],
      ['outsider', null],
    ] as const) {
      const user = await db.user.create({
        data: {
          email: `${name}-several-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
      if (role)
        await db.teamMember.create({ data: { userId: user.id, teamId, role } });
    }
    ids = (
      await db.saasVendor.createManyAndReturn({
        data: Array.from({ length: 101 }, (_, i) => ({
          slug: `several-${stamp}-${i}`,
          displayName: `V${String(200 - i)}`,
        })),
        select: { id: true },
      })
    ).map(r => r.id);
  });
  afterEach(async () => {
    await db.teamVendor.deleteMany({ where: { teamId } });
    await db.auditLog.deleteMany({
      where: { resourceId: { startsWith: `${teamId}:` } },
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.team.delete({ where: { id: teamId } });
    await db.saasVendor.deleteMany({ where: { id: { in: ids } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it.each(['owner', 'admin'])(
    'adds all of them for an %s, and audits each',
    async as => {
      const answer = await add({ vendorIds: ids.slice(0, 3) }, as);
      expect([answer.status, answer.body]).toEqual([
        201,
        { added: true, count: 3 },
      ]);
      expect((await inUse()).sort()).toEqual(ids.slice(0, 3).sort());
      const rows = await audits();
      expect(rows.map(r => r.resourceId).sort()).toEqual(
        ids
          .slice(0, 3)
          .map(id => `${teamId}:${id}`)
          .sort()
      );
      expect(rows.every(r => r.userId === users[as]!.id)).toBe(true);
      expect(rows[0]!.details).toMatchObject({
        teamId,
        slug: expect.stringContaining('several-'),
      });
    }
  );

  it.each(['member', 'outsider'])(
    'answers 404 to a %s and adds nothing',
    async as => {
      expect((await add({ vendorIds: ids.slice(0, 2) }, as)).status).toBe(404);
      expect(await inUse()).toEqual([]);
    }
  );

  it('answers 401 without a session', async () => {
    const response = await call(
      route.POST,
      'POST',
      `/api/teams/${teamId}/vendors`,
      {
        params: { teamId },
        body: { vendorIds: ids.slice(0, 2) },
      } as never
    );
    expect(response.status).toBe(401);
    expect(await inUse()).toEqual([]);
  });

  it('adds none when one of them is not in the catalog', async () => {
    const answer = await add({ vendorIds: [ids[0], randomUUID()] });
    expect(answer.status).toBe(404);
    expect(await inUse()).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it('takes up to 100, and refuses more, none, and a mixed body', async () => {
    for (const body of [
      { vendorIds: ids },
      { vendorIds: [] },
      { vendorIds: ['x'] },
      { vendorId: ids[0], vendorIds: [ids[1]] },
    ])
      expect((await add(body)).status).toBe(400);
    expect(await inUse()).toEqual([]);
    const answer = await add({ vendorIds: ids.slice(0, 100) });
    expect(answer.body).toEqual({ added: true, count: 100 });
    expect(await audits()).toHaveLength(100);
  });

  it('counts and audits only what changed: one in use stays as it is, a removed one is restored', async () => {
    const [kept, removed, fresh] = ids as [string, string, string];
    const long = new Date('2026-01-01T00:00:00Z');
    await db.teamVendor.createMany({
      data: [
        { teamId, vendorId: kept, createdAt: long },
        { teamId, vendorId: removed, createdAt: long, deletedAt: long },
      ],
    });
    const answer = await add({ vendorIds: [kept, removed, fresh, fresh] });
    expect(answer.body).toEqual({ added: true, count: 2 });
    const rows = new Map(
      (await db.teamVendor.findMany({ where: { teamId } })).map(r => [
        r.vendorId,
        r,
      ])
    );
    expect(rows.get(kept)).toMatchObject({ createdAt: long, addedById: null });
    expect(rows.get(removed)).toMatchObject({
      deletedAt: null,
      addedById: users['owner']!.id,
    });
    expect(rows.get(removed)!.createdAt.getTime()).toBeGreaterThan(
      long.getTime()
    );
    expect(rows.size).toBe(3);
    expect((await audits()).map(r => r.resourceId).sort()).toEqual(
      [removed, fresh].map(id => `${teamId}:${id}`).sort()
    );
  });

  it('lists those added together by name', async () => {
    await add({ vendorIds: ids.slice(0, 5) });
    const listed = await call(
      route.GET,
      'GET',
      `/api/teams/${teamId}/vendors`,
      {
        as: 'owner',
        params: { teamId },
      }
    );
    const names = (
      listed.body as { vendors: { vendor: { displayName: string } }[] }
    ).vendors.map(v => v.vendor.displayName);
    expect(names).toEqual(['V196', 'V197', 'V198', 'V199', 'V200']);
  });

  it('two at the same time add each vendor once', async () => {
    const [a, b] = await Promise.all([
      add({ vendorIds: ids.slice(0, 60) }),
      add({ vendorIds: ids.slice(20, 80).reverse() }, 'admin'),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const count = (r: typeof a) => (r.body as { count: number }).count;
    expect(count(a) + count(b)).toBe(80);
    expect(await inUse()).toHaveLength(80);
    expect(await audits()).toHaveLength(80);
  });

  it('restores only the rows of this team', async () => {
    const other = await db.team.create({
      data: { name: `other-${stamp}`, slug: `other-${stamp}` },
    });
    const gone = new Date('2026-01-01T00:00:00Z');
    await db.teamVendor.createMany({
      data: [teamId, other.id].map(team => ({
        teamId: team,
        vendorId: ids[0]!,
        deletedAt: gone,
      })),
    });
    await add({ vendorIds: [ids[0]] });
    expect(await inUse()).toEqual([ids[0]]);
    expect(
      await db.teamVendor.findFirst({ where: { teamId: other.id } })
    ).toMatchObject({ deletedAt: gone });
    await db.team.delete({ where: { id: other.id } });
  });

  it('several at the same time restore each vendor once, without a deadlock', async () => {
    const some = ids.slice(0, 100);
    for (let round = 0; round < 8; round++) {
      await db.teamVendor.deleteMany({ where: { teamId } });
      await db.auditLog.deleteMany({
        where: { resourceId: { startsWith: `${teamId}:` } },
      });
      await db.teamVendor.createMany({
        data: (round % 2 ? some : [...some].reverse()).map(vendorId => ({
          teamId,
          vendorId,
          deletedAt: new Date(),
        })),
      });
      const answers = await Promise.all([
        add({ vendorIds: some }),
        add({ vendorIds: some.slice(30).reverse() }),
        add({ vendorIds: some.slice(0, 70) }, 'admin'),
        add({ vendorId: some[50] }, 'admin'),
      ]);
      expect(answers.map(a => a.status)).toEqual([201, 201, 201, 201]);
      expect(await inUse()).toHaveLength(100);
      expect(await audits()).toHaveLength(100);
    }
  });

  it('one and several at the same time audit a vendor once', async () => {
    const answers = await Promise.all([
      add({ vendorIds: ids.slice(0, 10) }),
      ...ids.slice(0, 4).map(vendorId => add({ vendorId }, 'admin')),
    ]);
    expect(answers.every(a => a.status === 201)).toBe(true);
    expect(await audits()).toHaveLength(10);
  });

  it('still adds one with vendorId', async () => {
    const answer = await add({ vendorId: ids[0] });
    expect([answer.status, answer.body]).toEqual([201, { added: true }]);
  });
});

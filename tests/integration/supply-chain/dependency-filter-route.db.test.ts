// @vitest-environment node
/**
 * GET /api/supply-chain/projects/[id]/dependencies with `relation`, through the route: what the query says reaches the
 * list, a cursor keeps its own relation, and only the team may read it.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-filter-route.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import type { DependencyPage } from '@/app/lib/supply-chain/project-dependencies';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const stamp = `fr${Date.now()}`;

describe.skipIf(!url)('the relation in the query of the route', () => {
  let db: PrismaClient;
  let GET: Handler;
  let teamId: string;
  let projectId: string;
  const users: Record<string, { id: string; jwt: string }> = {};
  const call = callerFor(users, { clientIp: '198.51.100.74' });
  const read = (query: string, as: string | null = 'viewer') =>
    call(
      GET,
      'GET',
      `/api/supply-chain/projects/${projectId}/dependencies${query}`,
      { as, params: { id: projectId } }
    );
  const relationsOf = (body: unknown) => [
    ...new Set((body as DependencyPage).items.map(i => i.relation)),
  ];

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 3 });
    ({ GET } =
      (await import('@/app/api/supply-chain/projects/[id]/dependencies/route')) as unknown as {
        GET: Handler;
      });
    for (const name of ['viewer', 'outsider']) {
      const email = `${stamp}-${name}@example.test`;
      const { id } = await db.user.create({
        data: { email, passwordHash: 'x' },
      });
      users[name] = {
        id,
        jwt: signAccessToken({ sub: id, email, role: 'USER' }),
      };
    }
    teamId = (await db.team.create({ data: { name: stamp, slug: stamp } })).id;
    await db.teamMember.create({
      data: { teamId, userId: users['viewer']!.id, role: 'VIEWER' },
    });
    projectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: stamp, slug: stamp },
      })
    ).id;
    const set = await db.componentSet.create({
      data: { projectId, digest: stamp, componentCount: 130 },
    });
    await db.setComponent.createMany({
      data: Array.from({ length: 130 }, (_, i) => ({
        componentSetId: set.id,
        ecosystem: 'npm',
        name: `p${String(i).padStart(3, '0')}`,
        version: '1.0.0',
        direct: i % 2 === 0,
      })),
    });
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId,
        componentSetId: set.id,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.create({
      data: { projectId, ref: 'main', snapshotId: snapshot.id },
    });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it.each(['direct', 'transitive'])('gives only the %s ones', async kind => {
    const res = await read(`?relation=${kind}`);
    expect(res.status).toBe(200);
    expect(relationsOf(res.body)).toEqual([kind]);
    expect(res.body.items).toHaveLength(50);
  });

  it('gives all of them without it', async () => {
    const res = await read('');
    expect(relationsOf(res.body).sort()).toEqual(['direct', 'transitive']);
  });

  it('a cursor keeps the relation of its first page, whatever the query says', async () => {
    const { body } = await read('?relation=direct');
    const res = await read(
      `?cursor=${encodeURIComponent(body.nextCursor)}&relation=transitive`
    );
    expect(res.status).toBe(200);
    expect(relationsOf(res.body)).toEqual(['direct']);
    expect(res.body.items).toHaveLength(15);
  });

  it.each(['?relation=x', '?relation='])('refuses %s', async query => {
    expect((await read(query)).status).toBe(400);
  });

  it('is 404 for a user of no team of it, and 401 without a session', async () => {
    expect((await read('?relation=direct', 'outsider')).status).toBe(404);
    expect((await read('?relation=direct', null)).status).toBe(401);
  });
});

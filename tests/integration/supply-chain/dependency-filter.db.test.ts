// @vitest-environment node
/**
 * The dependency list narrowed to the direct, the transitive or the "not known" packages, against a real PostgreSQL: the
 * numbers, every page to the last, over more than one lockfile.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-filter.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { DependencyRelation } from '@/app/lib/supply-chain/dependency-heads';
import {
  DependencyQuerySchema,
  listProjectDependencies,
} from '@/app/lib/supply-chain/project-dependencies';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const stamp = `f${Date.now()}`;

describe.skipIf(!url)('the dependency list of one relation', () => {
  let db: PrismaClient;
  let teamId: string;
  let userId: string;
  let seq = 0;

  /** Lockfiles of a project: [kind, ecosystem, direct packages, other packages]. */
  const project = async (
    ...lockfiles: [kind: string, eco: string, direct: number, other: number][]
  ) => {
    const { id } = await db.supplyChainProject.create({
      data: { teamId, name: `${stamp}-${++seq}`, slug: `${stamp}-${seq}` },
    });
    for (const [kind, ecosystem, direct, other] of lockfiles) {
      const set = await db.componentSet.create({
        data: {
          projectId: id,
          digest: `${stamp}-${++seq}`,
          componentCount: direct + other,
        },
      });
      await db.setComponent.createMany({
        data: Array.from({ length: direct + other }, (_, i) => ({
          componentSetId: set.id,
          ecosystem,
          // (the direct ones are spread over the pages)
          name: `p${String((i * 7919) % 100_000).padStart(6, '0')}`,
          version: '1.0.0',
          direct: i < direct,
        })),
      });
      const snapshot = await db.dependencySnapshot.create({
        data: {
          projectId: id,
          componentSetId: set.id,
          ref: kind,
          lockfileKind: kind,
        },
      });
      await db.projectRefHead.create({
        data: { projectId: id, ref: kind, snapshotId: snapshot.id },
      });
    }
    return id;
  };
  /** Every page as the route reads them: the relation for the first one, only the cursor after it. */
  const all = async (id: string, relation?: DependencyRelation) => {
    const items: string[] = [];
    const sizes: number[] = [];
    let page = await listProjectDependencies(
      db,
      userId,
      id,
      undefined,
      undefined,
      relation
    );
    const { relations, total } = page!;
    for (;;) {
      sizes.push(page!.items.length);
      items.push(
        ...page!.items.map(i => `${i.ecosystem} ${i.name} ${i.relation}`)
      );
      if (!page!.nextCursor) break;
      page = await listProjectDependencies(
        db,
        userId,
        id,
        DependencyQuerySchema.parse({ cursor: page!.nextCursor }).cursor
      );
      expect(page!.relations).toBeUndefined();
    }
    return { items, sizes, relations, total };
  };

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 3 });
    teamId = (await db.team.create({ data: { name: stamp, slug: stamp } })).id;
    userId = (
      await db.user.create({
        data: { email: `${stamp}@example.test`, passwordHash: 'x' },
      })
    ).id;
    await db.teamMember.create({ data: { teamId, userId, role: 'VIEWER' } });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it('has the packages of that relation from all lockfiles, on every page, and nothing else', async () => {
    const id = await project(
      ['cargo-lock', 'crates.io', 60, 300],
      ['pnpm-lock', 'npm', 5, 280],
      ['poetry-lock', 'PyPI', 0, 70]
    );
    const every = await all(id);
    expect(every.items).toHaveLength(715);
    const counts = { direct: 65, transitive: 580, unknown: 70 };
    for (const relation of ['direct', 'transitive', 'unknown'] as const) {
      const one = await all(id, relation);
      // the same rows in the same order as in the whole list
      expect(one.items).toEqual(
        every.items.filter(i => i.endsWith(` ${relation}`))
      );
      expect(one.items).toHaveLength(counts[relation]);
      expect(one.sizes[0]).toBe(50);
      // the numbers are those of the whole list, whatever is shown
      expect([one.relations, one.total]).toEqual([counts, 715]);
    }
    expect(every.relations).toEqual(counts);
  });

  it.each([
    [['pnpm-lock', 'npm', 3, 0], { direct: 3, transitive: 0, unknown: 0 }],
    [['poetry-lock', 'PyPI', 0, 2], { direct: 0, transitive: 0, unknown: 2 }],
    [['pnpm-lock', 'npm', 0, 0], { direct: 0, transitive: 0, unknown: 0 }],
  ] as const)('of a lockfile with only %j', async (lockfile, counts) => {
    const id = await project([...lockfile]);
    for (const relation of ['direct', 'transitive', 'unknown'] as const) {
      const one = await all(id, relation);
      expect(one.items).toHaveLength(counts[relation]);
      expect(one.relations).toEqual(counts);
    }
  });

  it('a page that ends with a lockfile goes on with the next one of the same relation', async () => {
    const id = await project(
      ['cargo-lock', 'crates.io', 50, 9],
      ['pnpm-lock', 'npm', 2, 9]
    );
    const one = await all(id, 'direct');
    expect(one.sizes).toEqual([50, 2]);
    expect(new Set(one.items.map(i => i.split(' ')[2]))).toEqual(
      new Set(['direct'])
    );
    // and nothing is left when the next one has none
    const last = await project(
      ['cargo-lock', 'crates.io', 50, 9],
      ['poetry-lock', 'PyPI', 0, 9]
    );
    expect((await all(last, 'direct')).sizes).toEqual([50]);
  });
});

describe('the query', () => {
  it.each(['direct', 'transitive', 'unknown'])('takes %s', relation => {
    expect(DependencyQuerySchema.parse({ relation })).toEqual({ relation });
  });
  it.each([
    { relation: 'all' },
    { relation: '' },
    { relation: ['direct'] },
    {
      cursor: Buffer.from(
        JSON.stringify({ s: ['0b0e4b9e-8f0a-4c1e-9d59-0d6c5b7f6a11'], r: 'x' })
      ).toString('base64url'),
    },
  ])('refuses %j', query => {
    expect(DependencyQuerySchema.safeParse(query).success).toBe(false);
  });
});

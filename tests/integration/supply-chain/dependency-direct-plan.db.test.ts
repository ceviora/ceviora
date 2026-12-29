// @vitest-environment node
/**
 * The direct packages of the dependency list, against a real PostgreSQL: a set with few of them is not read through the
 * rows of the other projects, and versions of one name keep their order over the pages.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-direct-plan.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { DependencyRelation } from '@/app/lib/supply-chain/dependency-heads';
import {
  DependencyQuerySchema,
  listProjectDependencies,
} from '@/app/lib/supply-chain/project-dependencies';
import { planNodesOf, rowsReadOf } from './plan-test-helpers';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const stamp = `dp${Date.now()}`;

describe.skipIf(!url)('the direct packages of a set', () => {
  let db: PrismaClient;
  let teamId: string;
  let userId: string;
  let seq = 0;

  /** A project whose lockfile has these packages. */
  const project = async (
    rows: { name: string; version: string; direct: boolean }[]
  ) => {
    const { id } = await db.supplyChainProject.create({
      data: { teamId, name: `${stamp}-${++seq}`, slug: `${stamp}-${seq}` },
    });
    const set = await db.componentSet.create({
      data: {
        projectId: id,
        digest: `${stamp}-${seq}`,
        componentCount: rows.length,
      },
    });
    await db.setComponent.createMany({
      data: rows.map(r => ({
        ...r,
        componentSetId: set.id,
        ecosystem: 'npm',
      })),
    });
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId: id,
        componentSetId: set.id,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.create({
      data: { projectId: id, ref: 'main', snapshotId: snapshot.id },
    });
    return id;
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

  it('are read alone, however many rows the other projects have before them', async () => {
    const DIRECT = 30;
    const packages = (n: number, direct: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => ({
        name: `${prefix}${String(i).padStart(6, '0')}`,
        version: '1.0.0',
        direct: i < direct,
      }));
    for (let i = 0; i < 20; i++) await project(packages(1000, 350, 'a'));
    // (its names come last in the index over the names)
    const id = await project(packages(8000, DIRECT, 'z'));
    await db.$executeRawUnsafe('ANALYZE set_components');

    let read: number | null = null;
    const watching = new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (prop !== '$queryRaw')
          return typeof value === 'function' ? value.bind(target) : value;
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.reduce(
            (sql, part, i) => sql + (i === 0 ? '' : `$${i}`) + part,
            ''
          );
          if (text.includes('FROM set_components'))
            read = rowsReadOf(
              planNodesOf(
                await target.$queryRawUnsafe(
                  `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
                  ...values
                )
              ),
              'set_components'
            );
          return target.$queryRawUnsafe(text, ...values);
        };
      },
    });
    const page = await listProjectDependencies(
      watching,
      userId,
      id,
      undefined,
      undefined,
      'direct'
    );
    expect(page!.items).toHaveLength(DIRECT);
    expect(read).toBe(DIRECT);
  }, 60_000);

  it('come in the order of the whole list when one name has many versions, on every page', async () => {
    // 260 versions over 4 names: both page ends (50 and 250) are inside a name
    const id = await project(
      Array.from({ length: 260 }, (_, i) => ({
        name: `n${i % 4}`,
        version: `${(i * 37) % 260}.0.0`,
        direct: true,
      }))
    );
    const all = async (relation?: DependencyRelation) => {
      const items: string[] = [];
      let page = await listProjectDependencies(
        db,
        userId,
        id,
        undefined,
        undefined,
        relation
      );
      for (;;) {
        items.push(...page!.items.map(i => `${i.name}@${i.version}`));
        if (!page!.nextCursor) return items;
        page = await listProjectDependencies(
          db,
          userId,
          id,
          DependencyQuerySchema.parse({ cursor: page!.nextCursor }).cursor
        );
      }
    };
    const direct = await all('direct');
    expect(new Set(direct).size).toBe(260);
    expect(direct).toEqual(await all());
  });
});

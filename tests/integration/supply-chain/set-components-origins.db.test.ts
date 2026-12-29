// @vitest-environment node
/**
 * The columns of `set_components` for the origins of a package and the partial index of the direct ones (ADR-0033)
 * against a real PostgreSQL: the values an insert that does not name the columns gets, the bounds of the column, and
 * the shape of the index.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/set-components-origins.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('set_components origins against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let setId: string;
  const stamp = `${Date.now()}`;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 2 });
    teamId = (
      await db.team.create({
        data: { name: `so-${stamp}`, slug: `so-${stamp}` },
      })
    ).id;
    const project = await db.supplyChainProject.create({
      data: { teamId, name: `so-${stamp}`, slug: `so-${stamp}` },
    });
    setId = (
      await db.componentSet.create({
        data: { projectId: project.id, digest: 'd', componentCount: 1 },
      })
    ).id;
  });

  afterAll(async () => {
    if (teamId) await db.team.delete({ where: { id: teamId } });
    await db?.$disconnect();
  });

  it('a row written without the columns is "not recorded"', async () => {
    // the statement of the code that does not know the columns yet (and of an older release after a rollback)
    await db.$executeRaw`
      INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev)
      VALUES (${setId}, 'npm', 'left-pad', '1.0.0', false, false)`;
    const row = await db.setComponent.findFirstOrThrow({
      where: { componentSetId: setId, name: 'left-pad' },
    });
    expect(row.origins).toEqual([]);
    expect(row.originState).toBe(0);
    // (Prisma reads a NULL list as an empty one: the default is seen in SQL only)
    const [raw] = await db.$queryRaw<{ missing: boolean }[]>`
      SELECT origins IS NULL AS missing FROM set_components
      WHERE "componentSetId" = ${setId} AND name = 'left-pad'`;
    expect(raw).toEqual({ missing: false });
  });

  it('keeps the names in the order they are given, up to the longest stored name', async () => {
    const origins = ['b', 'a', 'x'.repeat(512)];
    await db.setComponent.create({
      data: {
        componentSetId: setId,
        ecosystem: 'npm',
        name: 'with-origins',
        version: '1.0.0',
        origins,
        originState: 2,
      },
    });
    const row = await db.setComponent.findFirstOrThrow({
      where: { componentSetId: setId, name: 'with-origins' },
    });
    expect(row.origins).toEqual(origins);
    expect(row.originState).toBe(2);
    await expect(
      db.setComponent.create({
        data: {
          componentSetId: setId,
          ecosystem: 'npm',
          name: 'too-long',
          version: '1.0.0',
          origins: ['x'.repeat(513)],
        },
      })
    ).rejects.toThrow();
  });

  it('has an index of the direct rows only, by set', async () => {
    const rows = await db.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'set_components' AND indexname = 'set_components_direct'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/\("componentSetId"\) WHERE direct$/);
  });
});

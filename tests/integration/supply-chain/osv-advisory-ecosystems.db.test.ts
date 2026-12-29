// @vitest-environment node
/**
 * osv_advisory_ecosystems (ADR-0032) against a real PostgreSQL: the composite primary key, the foreign key with
 * ON DELETE CASCADE, and that the existing OSV tables are not affected. Nothing in the app reads or writes the table yet.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-advisory-ecosystems.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('osv_advisory_ecosystems against PostgreSQL', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  const id = (n: string) => `ECO-${n}-${stamp}`;
  const modified = new Date('2026-12-01T00:00:00.000Z');

  const advisory = (advisoryId: string) =>
    db.osvAdvisory.create({
      data: { id: advisoryId, modified, aliases: [], raw: {} },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
  });

  afterAll(async () => {
    await db.osvAdvisory.deleteMany({ where: { id: { endsWith: stamp } } });
    await db.$disconnect();
  });

  it('one advisory can be listed under two ecosystems (the shared-id case)', async () => {
    await advisory(id('shared'));
    await db.osvAdvisoryEcosystem.createMany({
      data: [
        { ecosystem: 'npm', advisoryId: id('shared'), modified },
        { ecosystem: 'pypi', advisoryId: id('shared'), modified },
      ],
    });
    const rows = await db.osvAdvisoryEcosystem.findMany({
      where: { advisoryId: id('shared') },
      orderBy: { ecosystem: 'asc' },
    });
    expect(rows.map(r => r.ecosystem)).toEqual(['npm', 'pypi']);
    expect(rows[0]?.modified.toISOString()).toBe(modified.toISOString());
  });

  it('(ecosystem, advisoryId) is unique', async () => {
    await advisory(id('dup'));
    await db.osvAdvisoryEcosystem.create({
      data: { ecosystem: 'npm', advisoryId: id('dup'), modified },
    });
    await expect(
      db.osvAdvisoryEcosystem.create({
        data: { ecosystem: 'npm', advisoryId: id('dup'), modified },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
    // The same pair is a no-op for the ON CONFLICT DO NOTHING path the sync will use
    const res = await db.osvAdvisoryEcosystem.createMany({
      data: [{ ecosystem: 'npm', advisoryId: id('dup'), modified }],
      skipDuplicates: true,
    });
    expect(res.count).toBe(0);
  });

  it('rejects a row whose advisory does not exist (foreign key)', async () => {
    await expect(
      db.osvAdvisoryEcosystem.create({
        data: { ecosystem: 'npm', advisoryId: id('missing'), modified },
      })
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('deleting the advisory cascades to its ecosystem rows only', async () => {
    await advisory(id('gone'));
    await advisory(id('kept'));
    await db.osvAdvisoryEcosystem.createMany({
      data: [
        { ecosystem: 'npm', advisoryId: id('gone'), modified },
        { ecosystem: 'pypi', advisoryId: id('gone'), modified },
        { ecosystem: 'npm', advisoryId: id('kept'), modified },
      ],
    });
    await db.osvAdvisory.delete({ where: { id: id('gone') } });
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { advisoryId: id('gone') } })
    ).toBe(0);
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { advisoryId: id('kept') } })
    ).toBe(1);
  });

  it('is independent of the existing tables: an advisory without ecosystem rows still stores and reads', async () => {
    await db.osvAdvisory.create({
      data: {
        id: id('plain'),
        modified,
        aliases: [],
        raw: {},
        versions: {
          create: [{ ecosystem: 'npm', name: 'x', version: '1.0.0' }],
        },
      },
    });
    const found = await db.osvAdvisory.findUnique({
      where: { id: id('plain') },
      include: { versions: true, ecosystems: true },
    });
    expect(found?.versions).toHaveLength(1);
    expect(found?.ecosystems).toEqual([]);
  });

  it('has exactly the two indexes the queries rely on: the primary key (ecosystem, advisoryId) and advisoryId', async () => {
    const rows = await db.$queryRaw<
      Array<{ indexdef: string }>
    >`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'osv_advisory_ecosystems' ORDER BY indexname`;
    const defs = rows.map(r => r.indexdef.replace(/^.*USING /, ''));
    expect(defs).toHaveLength(2);
    expect(defs).toEqual(
      expect.arrayContaining([
        'btree (ecosystem, "advisoryId")',
        'btree ("advisoryId")',
      ])
    );
  });
});

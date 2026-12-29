// @vitest-environment node
/**
 * The inbox never sorts the later rows of `set_components` to find one (ADR-0033 section 1), against a real PostgreSQL.
 * With statistics that count the table as empty, a sort and the walk along the primary key cost the same on paper, so
 * which one is taken changes from run to run; here the sort is made the cheaper one on purpose.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-relation-sort-plan.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { readDirect } from '@/app/lib/supply-chain/team-findings';
import { planNodesOf, rowsReadOf } from './plan-test-helpers';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const PACKAGES = 5_000;
const KEYS = 100;
class Undo extends Error {}

describe.skipIf(!url)('whether a package is direct', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 2 });
  });
  afterAll(async () => {
    // (the row count that ANALYZE wrote is not undone with the transaction)
    await db.$executeRaw`ANALYZE set_components`;
    await db.$disconnect();
  });

  const keysOf = (setId: string) =>
    Array.from({ length: KEYS }, (_, i) => ({
      setId,
      ecosystem: 'npm',
      name: `p${i + 1}`,
      version: '1.0.0',
    }));

  /** Runs `check` on a set of PACKAGES packages (p1 is direct), and undoes everything. */
  const withSet = (
    check: (tx: Prisma.TransactionClient, setId: string) => Promise<void>
  ) =>
    db
      .$transaction(
        async tx => {
          const slug = `sp-${Date.now()}`;
          const team = await tx.team.create({ data: { name: slug, slug } });
          const project = await tx.supplyChainProject.create({
            data: { teamId: team.id, name: slug, slug },
          });
          const { id: setId } = await tx.componentSet.create({
            data: { projectId: project.id, digest: slug, componentCount: 1 },
          });
          const fill = () => tx.$executeRaw`
            INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev)
            SELECT ${setId}, 'npm', 'p' || g, '1.0.0', g = 1, false FROM generate_series(1, ${PACKAGES}::int) g`;
          // Pages without rows: an empty table that was never filled is not counted as empty
          await fill();
          await tx.$executeRaw`DELETE FROM set_components`;
          await tx.$executeRaw`ANALYZE set_components`;
          await fill();
          await check(tx, setId);
          throw new Undo();
        },
        { timeout: 50_000 }
      )
      .catch(error => {
        if (!(error instanceof Undo)) throw error;
      });

  it('reads one row per package when a sort looks cheaper', async () => {
    await withSet(async (tx, setId) => {
      await tx.$executeRaw`SET LOCAL seq_page_cost = 0`;
      let read = -1;
      const watching = {
        $queryRaw: async (sql: Prisma.Sql) => {
          if (sql.text.includes('set_components'))
            read = rowsReadOf(
              planNodesOf(
                await tx.$queryRawUnsafe(
                  `EXPLAIN (ANALYZE, FORMAT JSON) ${sql.text}`,
                  ...sql.values
                )
              ),
              'set_components'
            );
          return tx.$queryRaw(sql);
        },
      };
      const rows = await readDirect(watching as never, keysOf(setId));
      expect(rows.filter(r => r.direct).map(r => r.i)).toEqual([1]);
      expect(rows).toHaveLength(KEYS);
      expect(read).toBe(KEYS);
    });
  }, 60_000);

  it('has the setting off for the read with a whole client too', async () => {
    const seen: string[] = [];
    const watching = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction')
          return Reflect.get(target, prop) as unknown;
        return (
          run: (tx: unknown) => Promise<unknown>,
          options: { maxWait?: number }
        ) => {
          expect(options.maxWait).toBe(10_000);
          return db.$transaction(tx =>
            run({
              $queryRaw: async (sql: Prisma.Sql) => {
                if (sql.text.includes('set_components')) {
                  const [row] = await tx.$queryRaw<
                    { v: string }[]
                  >`SELECT current_setting('enable_sort') AS v`;
                  seen.push(row!.v);
                }
                return tx.$queryRaw(sql);
              },
            })
          );
        };
      },
    });
    await readDirect(watching, keysOf('none'));
    expect(seen).toEqual(['off']);
  });

  it('puts the setting back in the transaction of a caller, and leaves none on a connection', async () => {
    const sort = async (tx: Pick<PrismaClient, '$queryRaw'>) =>
      (
        await tx.$queryRaw<
          { v: string }[]
        >`SELECT current_setting('enable_sort') AS v`
      )[0]!.v;
    await withSet(async (tx, setId) => {
      expect(await readDirect(tx, keysOf(setId))).toHaveLength(KEYS);
      expect(await sort(tx)).toBe('on');
      await tx.$executeRaw`SET LOCAL enable_sort = off`;
      await readDirect(tx, keysOf(setId));
      expect(await sort(tx)).toBe('off');
    });
    expect(await readDirect(db, keysOf('none'))).toEqual([]);
    expect(await Promise.all([sort(db), sort(db)])).toEqual(['on', 'on']);
  }, 60_000);
});

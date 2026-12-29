// @vitest-environment node
/**
 * The writer and the reader of the closed periods (ADR-0023 section 5) with statistics that count the tables as empty,
 * which an ANALYZE just after a large delete leaves for a minute or so: the planner then pairs every row with every
 * row. A reopen finds its rows within a limit and writes them by primary key; the history looks each finding up once.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-periods-statistics.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  reopenFindings,
  withProjectLock,
} from '@/app/lib/supply-chain/findings';
import { listFindingHistory } from '@/app/lib/supply-chain/finding-history';

type Tx = Prisma.TransactionClient;
const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const TABLES = ['project_finding_periods', 'project_findings'];
const FINDINGS = 6_000;
const NOW = new Date('2094-03-04T05:06:07Z');

interface PlanNode {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Join Filter'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
/** Rows the nodes of a plan produced or read and threw away, times their loops. */
const workOf = (node: PlanNode): number =>
  ((node['Actual Rows'] ?? 0) +
    (node['Rows Removed by Join Filter'] ?? 0) +
    (node['Rows Removed by Filter'] ?? 0)) *
    (node['Actual Loops'] ?? 1) +
  (node.Plans ?? []).reduce((n, c) => n + workOf(c), 0);

describe.skipIf(!url)('closed periods with statistics of empty tables', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  const schema = `periodstats_${stamp}`;
  const advisoryId = `GHSA-pstats-${stamp}`;
  let userId: string;
  let teamId: string;
  let project: string;
  const s = (t: string) => `${schema}.${t}`;
  const run = (sql: string) => db.$executeRawUnsafe(sql);

  /** A transaction whose tables are the private ones (the advisories too); everything else is read from `public`. */
  const inTransaction = <T>(fn: (tx: Tx) => Promise<T>) =>
    withProjectLock(db, project, fn, {
      before: async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path = ${schema}, public`);
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`);
      },
    });
  /** `tx` with one of its raw calls replaced. */
  const withCall = (
    tx: Tx,
    name: '$queryRaw' | '$executeRaw',
    replace: (args: unknown[], go: () => unknown) => unknown
  ): Tx =>
    new Proxy(tx, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (typeof v !== 'function') return v;
        if (prop !== name) return v.bind(target);
        return (...args: unknown[]) =>
          replace(args, () =>
            (v as (...a: unknown[]) => unknown).apply(target, args)
          );
      },
    });
  const keys = Array.from({ length: FINDINGS }, (_, i) => ({
    advisoryId,
    ecosystem: 'npm',
    name: `pkg-${i + 1}`,
    version: '1.0.0',
  }));

  /** The tables anew: pages of dead rows and an ANALYZE that saw no live row, then the rows of the project. */
  const build = async () => {
    for (const t of TABLES) {
      await run(`DROP TABLE IF EXISTS ${s(t)}`);
      await run(`CREATE TABLE ${s(t)} (LIKE public.${t} INCLUDING ALL)`);
      await run(`ALTER TABLE ${s(t)} SET (autovacuum_enabled = false)`);
    }
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
      SELECT 'junk-' || g, 'junk', 'junk', 'npm', 'junk-' || g, '1' FROM generate_series(1, 20000) g`);
    await run(`INSERT INTO ${s('project_finding_periods')} (id, "findingId", "projectId", "isMalicious", "openedAt", "resolvedAt")
      SELECT 'junk-' || g, 'junk-' || g, 'junk', false, now(), now() FROM generate_series(1, 20000) g`);
    for (const t of TABLES) await run(`DELETE FROM ${s(t)}`);
    await run(`ANALYZE ${TABLES.map(s).join(', ')}`);
    const [stat] = await db.$queryRawUnsafe<
      Array<{ relpages: number; reltuples: number }>
    >(
      `SELECT relpages, reltuples FROM pg_class WHERE oid = '${s('project_findings')}'::regclass`
    );
    expect(stat!.relpages).toBeGreaterThan(100);
    expect(stat!.reltuples).toBe(0);
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version, "openedAt", "resolvedAt")
      SELECT 'f-' || g, '${project}', '${advisoryId}', 'npm', 'pkg-' || g, '1.0.0', '2094-01-01', '2094-02-01'
      FROM generate_series(1, ${FINDINGS}) g`);
    // the findings of other projects under the same advisory: the history must not read them
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version, "openedAt", "resolvedAt")
      SELECT 'o-' || g, 'other-' || (g % 20), '${advisoryId}', 'npm', 'pkg-' || g, '1.0.0', '2094-01-01', '2094-02-01'
      FROM generate_series(1, 60000) g`);
    await run(`INSERT INTO ${s('project_finding_periods')} (id, "findingId", "projectId", "isMalicious", "openedAt", "resolvedAt")
      SELECT gen_random_uuid()::text, 'f-' || g, '${project}', false, '2093-01-01', '2093-02-01'
      FROM generate_series(1, ${FINDINGS}) g`);
  };
  const count = async (where: string) =>
    Number(
      (
        await db.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*) AS n FROM ${where}`
        )
      )[0]!.n
    );

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    await run(`CREATE SCHEMA ${schema}`);
    userId = (
      await db.user.create({
        data: { email: `pstats-${stamp}@example.test`, passwordHash: 'x' },
      })
    ).id;
    teamId = (
      await db.team.create({
        data: {
          name: `pstats-${stamp}`,
          slug: `pstats-${stamp}`,
          members: { create: { userId, role: 'OWNER' } },
        },
      })
    ).id;
    project = (
      await db.supplyChainProject.create({
        data: { teamId, name: `pstats-${stamp}`, slug: `pstats-${stamp}` },
      })
    ).id;
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: NOW,
        isMalicious: false,
        aliases: [],
        raw: {},
      },
    });
    // few advisories that are known to be few: with them in the join the planner goes through every finding per key
    // (a private table: the rows other tests leave in the shared one would hide that)
    await run(
      `CREATE TABLE ${s('osv_advisories')} (LIKE public.osv_advisories INCLUDING ALL)`
    );
    await run(
      `INSERT INTO ${s('osv_advisories')} SELECT * FROM public.osv_advisories WHERE id = '${advisoryId}'`
    );
    await run(`ANALYZE ${s('osv_advisories')}`);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it('a reopen of every finding ends, reopens each once and keeps each period', async () => {
    await build();
    const warn = vi.spyOn(logger, 'warn');
    const started = Date.now();
    const reopened = await inTransaction(tx =>
      reopenFindings(tx, project, keys, NOW)
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    // the read is planned well by itself: the limit and the second read are only a safeguard
    const fallbacks = warn.mock.calls.filter(c =>
      JSON.stringify(c).includes('reopen-fallback')
    );
    warn.mockRestore();
    expect(fallbacks).toEqual([]);
    expect(reopened).toBe(FINDINGS);
    expect(
      await count(
        `${s('project_findings')} WHERE "resolvedAt" IS NULL AND "projectId" = '${project}'`
      )
    ).toBe(FINDINGS);
    expect(await count(s('project_finding_periods'))).toBe(2 * FINDINGS);
  }, 60_000);

  it('a reopen whose read reached the limit does the same through the other read, and says so once', async () => {
    await build();
    const warn = vi.spyOn(logger, 'warn');
    let reads = 0;
    const nestloop: string[] = [];
    const reopened = await inTransaction(tx =>
      reopenFindings(
        withCall(tx, '$queryRaw', async (args, go) => {
          if (
            !String((args[0] as readonly string[])[0]).includes('SELECT p.id\n')
          )
            return go();
          const [now] = await tx.$queryRawUnsafe<Array<{ v: string }>>(
            `SELECT current_setting('enable_nestloop') AS v`
          );
          nestloop.push(now!.v);
          return ++reads === 1
            ? tx.$queryRawUnsafe('SELECT pg_sleep(5)')
            : go();
        }),
        project,
        keys.slice(0, 40),
        NOW,
        300
      )
    );
    const said = warn.mock.calls.filter(c =>
      JSON.stringify(c).includes('reopen-fallback')
    );
    warn.mockRestore();
    expect({ reopened, reads, said: said.length, nestloop }).toEqual({
      reopened: 40,
      reads: 2,
      said: 1,
      nestloop: ['on', 'off'], // the second read may not pair the rows one by one
    });
  }, 60_000);

  it('the history looks each finding of a period up once', async () => {
    await build();
    const work: number[] = [];
    const page = await inTransaction(tx =>
      listFindingHistory(
        withCall(tx, '$queryRaw', async (args, go) => {
          const sql = args[0] as Prisma.Sql;
          if (typeof sql.text === 'string' && sql.text.includes('united')) {
            const [plan] = await tx.$queryRawUnsafe<
              Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>
            >(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql.text}`, ...sql.values);
            work.push(workOf(plan!['QUERY PLAN'][0]!.Plan));
          }
          return go();
        }) as unknown as PrismaClient,
        userId,
        project
      )
    );
    expect(page!.items).toHaveLength(50);
    expect(work).toHaveLength(1);
    // some 33 per row, through all the nodes; reading a table once per item was 1.6 million, periods x findings is 36
    expect(work[0]).toBeLessThan(60 * 2 * FINDINGS);
  }, 60_000);
});

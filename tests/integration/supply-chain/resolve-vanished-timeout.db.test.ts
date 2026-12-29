// @vitest-environment node
/**
 * R1 (`resolveVanishedFindings`) reads the vanished findings with the usual statement for R1_READ_TIMEOUT_MS and, when
 * that runs out, with a full join. The usual statement pairs every finding with every component when an ANALYZE has
 * counted `set_components` as empty (it can, right after a large delete), and took minutes.
 *
 * The statistics are made with plain INSERT / DELETE / ANALYZE on private copies of the five tables, in a schema of
 * their own (`SET LOCAL search_path`), with autovacuum off on them: the rows other tests leave cannot hide the empty
 * statistics, and nothing of the real tables is touched.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/resolve-vanished-timeout.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { isStatementTimeoutError } from '@/lib/db-errors';
import { logger } from '@/app/lib/monitoring/logger';
import {
  R1_READ_TIMEOUT_MS,
  resolveVanishedFindings,
  withProjectLock,
} from '@/app/lib/supply-chain/findings';

type Tx = Prisma.TransactionClient;
const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const NOW = new Date('2094-03-04T05:06:07Z');
const TABLES = [
  'set_components',
  'component_sets',
  'dependency_snapshots',
  'project_ref_heads',
  'project_findings',
];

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

/** `tx` with the reads of R1 replaced (its `$queryRaw`, except the one that asks for the timeout of the caller). */
const withReads = (
  tx: Tx,
  read: (text: string, values: unknown[], run: () => unknown) => unknown
): Tx =>
  new Proxy(tx, {
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown;
      if (prop !== '$queryRaw')
        return typeof v === 'function' ? v.bind(target) : v;
      return (strings: TemplateStringsArray, ...values: unknown[]) =>
        strings[0]!.includes('statement_timeout')
          ? (v as (...a: unknown[]) => unknown).call(target, strings, ...values)
          : read(
              strings.reduce(
                (q, part, i) => q + (i === 0 ? '' : '$' + i) + part
              ),
              values,
              () =>
                (v as (...a: unknown[]) => unknown).call(
                  target,
                  strings,
                  ...values
                )
            );
    },
  });

describe.skipIf(!url)('R1: a read that runs out of time', () => {
  let db: PrismaClient;
  const schema = `r1time_${Date.now()}`;
  const project = 'r1stats-project';
  const s = (t: string) => `${schema}.${t}`;
  const run = (sql: string) => db.$executeRawUnsafe(sql);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    await run(`CREATE SCHEMA ${schema}`);
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (!db) return;
    await run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.$disconnect();
  });

  const analyzeAll = () => run(`ANALYZE ${TABLES.map(s).join(', ')}`);

  /** Pages full of dead rows and an ANALYZE that saw no live row, in every table of the query. */
  const emptyTheStatistics = async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO ${s('component_sets')} (id, "projectId", digest, "componentCount")
       SELECT 'junk-' || j, 'junk', md5('junk-' || j), 750 FROM generate_series(0, 199) j`
    );
    await db.$executeRawUnsafe(`
      INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
      SELECT 'set-~junk-' || (g % 200), 'npm', 'junk-' || g, '1.0.0' FROM generate_series(1, 80000) g`);
    await db.$executeRawUnsafe(
      `INSERT INTO ${s('dependency_snapshots')} (id, "projectId", "componentSetId", ref, "lockfileKind")
       SELECT 'junk-' || j, 'junk', 'junk-' || j, 'junk-' || j, 'pnpm-lock' FROM generate_series(0, 199) j`
    );
    await db.$executeRawUnsafe(
      `INSERT INTO ${s('project_ref_heads')} ("projectId", ref, "snapshotId")
       SELECT 'junk', 'junk-' || j, 'junk-' || j FROM generate_series(0, 199) j`
    );
    await db.$executeRawUnsafe(
      `INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
       SELECT gen_random_uuid()::text, 'junk', 'junk', 'npm', 'junk-' || g, '1.0.0' FROM generate_series(1, 5000) g`
    );
    for (const t of TABLES) await db.$executeRawUnsafe(`DELETE FROM ${s(t)}`);
    await analyzeAll();
    // the bad statistics are really there: pages from the dead rows, and not one live row counted
    const [stat] = await db.$queryRawUnsafe<
      Array<{ relpages: number; reltuples: number }>
    >(
      `SELECT relpages, reltuples FROM pg_class WHERE oid = '${s('set_components')}'::regclass`
    );
    expect(stat!.relpages).toBeGreaterThan(300);
    expect(stat!.reltuples).toBe(0);
  };

  /** `present` findings that are in the one head of `components`, and 40 that are in none. */
  const build = async (present: number, components: number) => {
    await run(`INSERT INTO ${s('component_sets')} (id, "projectId", digest, "componentCount")
      VALUES ('set-1', '${project}', 'd', ${components})`);
    await run(`INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
      SELECT 'set-1', 'npm', 'pkg-' || g, '1.0.0' FROM generate_series(1, ${components}) g`);
    await run(`INSERT INTO ${s('dependency_snapshots')} (id, "projectId", "componentSetId", ref, "lockfileKind")
      VALUES ('snap-1', '${project}', 'set-1', 'main', 'pnpm-lock')`);
    await run(`INSERT INTO ${s('project_ref_heads')} ("projectId", ref, "snapshotId")
      VALUES ('${project}', 'main', 'snap-1')`);
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
      SELECT 'f-' || g, '${project}', 'ADV-1', 'npm', CASE WHEN g <= ${present} THEN 'pkg-' ELSE 'gone-' END || g, '1.0.0'
      FROM generate_series(1, ${present + 40}) g`);
  };

  /**
   * New, empty tables. Not a TRUNCATE: the statistics of the columns that an earlier test left would stay (an ANALYZE of
   * an empty table does not replace them), and the planner would then not be as wrong as the tests mean it to be.
   */
  const newTables = async () => {
    for (const t of TABLES) {
      await run(`DROP TABLE IF EXISTS ${s(t)}`);
      await run(`CREATE TABLE ${s(t)} (LIKE public.${t} INCLUDING ALL)`);
      await run(`ALTER TABLE ${s(t)} SET (autovacuum_enabled = false)`);
    }
  };

  /** A transaction of a caller: its own statement_timeout, and the private tables. */
  const inTransaction = <T>(timeout: string, fn: (tx: Tx) => Promise<T>) =>
    withProjectLock(db, project, fn, {
      before: async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path = ${schema}`);
        await tx.$executeRawUnsafe(
          `SET LOCAL statement_timeout = '${timeout}'`
        );
      },
    });
  const timeoutNow = async (tx: Tx) =>
    (
      await tx.$queryRawUnsafe<Array<{ v: string }>>(
        `SELECT current_setting('statement_timeout') AS v`
      )
    )[0]!.v;
  const openLeft = async () =>
    Number(
      (
        await db.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*) AS n FROM ${s('project_findings')} WHERE "resolvedAt" IS NULL`
        )
      )[0]!.n
    );

  // 500 findings against 20,000 components: 8 s and more in the usual read with these statistics
  it.each(['30s', '0', '2min', '1500ms'])(
    'empty statistics, a caller with statement_timeout %s: stops the read, closes the vanished ones, and leaves the transaction as it was',
    async timeout => {
      await newTables();
      await emptyTheStatistics();
      await build(500, 20_000);
      const warn = vi.spyOn(logger, 'warn');
      const started = Date.now();
      const out = await inTransaction(timeout, async tx => {
        const before = await timeoutNow(tx);
        await tx.$executeRawUnsafe(
          `UPDATE project_findings SET severity = 3 WHERE id = 'f-1'`
        );
        // rounds of 15: the 40 are closed in three, and the read runs out of time in the first only
        const resolved = await resolveVanishedFindings(
          tx,
          [project],
          NOW,
          15,
          300
        );
        return { resolved, before, after: await timeoutNow(tx) };
      });
      expect(Date.now() - started).toBeLessThan(300 + 2_000);
      expect(out.resolved).toBe(40);
      expect(out.after).toBe(out.before);
      expect(await openLeft()).toBe(500);
      const [first] = await db.$queryRawUnsafe<Array<{ severity: number }>>(
        `SELECT severity FROM ${s('project_findings')} WHERE id = 'f-1'`
      );
      expect(first!.severity).toBe(3); // written before the timeout
      const fallbacks = warn.mock.calls.filter(c =>
        JSON.stringify(c).includes('r1-fallback')
      );
      expect(fallbacks.length).toBe(1);
    },
    60_000
  );

  it('a caller whose own statement_timeout is not longer keeps it, and gets its timeout', async () => {
    await newTables();
    await emptyTheStatistics();
    await build(500, 20_000);
    const error = await inTransaction('300ms', tx =>
      resolveVanishedFindings(tx, [project], NOW, 15, 300)
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(isStatementTimeoutError(error)).toBe(true);
    expect(await openLeft()).toBe(540);
  }, 60_000);

  it('usable statistics: one usual read a round, no full join, and the timeout of the caller is back', async () => {
    await newTables();
    await build(500, 20_000);
    await analyzeAll();
    const reads: string[] = [];
    const warn = vi.spyOn(logger, 'warn');
    const out = await inTransaction('30s', async tx => ({
      resolved: await resolveVanishedFindings(
        withReads(tx, (text, _values, go) => {
          reads.push(text);
          return go();
        }),
        [project],
        NOW,
        15,
        R1_READ_TIMEOUT_MS
      ),
      after: await timeoutNow(tx),
    }));
    expect(out).toEqual({ resolved: 40, after: '30s' });
    expect(reads.length).toBe(3);
    expect(reads.filter(t => t.includes('FULL JOIN'))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  it('an error that is not a timeout is thrown as it is', async () => {
    await newTables();
    await build(5, 10);
    const broken = new Error('not a timeout');
    await expect(
      inTransaction('30s', tx =>
        resolveVanishedFindings(
          withReads(tx, () => Promise.reject(broken)),
          [project],
          NOW,
          15,
          R1_READ_TIMEOUT_MS
        )
      )
    ).rejects.toBe(broken);
    expect(await openLeft()).toBe(45);
  });

  it.each(['emptied', 'fresh'] as const)(
    'the full join reads the components of the project and its findings once, and nothing of the other projects (%s statistics)',
    async stats => {
      await newTables();
      if (stats === 'emptied') await emptyTheStatistics();
      await build(6_000, 60_000);
      // the components of other projects: the read must not pass them (the index on the name has the order of a DISTINCT)
      await run(`INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
        SELECT 'other-' || (g % 200), 'npm', 'pkg-' || g, '1.0.0' FROM generate_series(1, 600000) g`);
      if (stats === 'fresh') await analyzeAll();
      const work: number[] = [];
      const resolved = await inTransaction('30s', tx =>
        resolveVanishedFindings(
          withReads(tx, async (text, values, go) => {
            const [plan] = await tx.$queryRawUnsafe<
              Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>
            >(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, ...values);
            work.push(workOf(plan!['QUERY PLAN'][0]!.Plan));
            return go();
          }),
          [project],
          NOW,
          10_000,
          0
        )
      );
      expect(resolved).toBe(40);
      expect(work.length).toBe(1);
      // each row passes a handful of nodes; findings x components is 360 million
      expect(work[0]).toBeLessThan(12 * (6_000 + 60_000));
    },
    60_000
  );

  it('the full join is read once, and closes what it found in rounds', async () => {
    await newTables();
    await build(500, 1_000);
    let reads = 0;
    const rounds: number[] = [];
    const resolved = await inTransaction('30s', tx => {
      const counted = withReads(tx, (_text, _values, go) => {
        reads++;
        return go();
      });
      return resolveVanishedFindings(
        new Proxy(counted, {
          get(target, prop) {
            const v = Reflect.get(target, prop) as unknown;
            if (prop !== '$executeRaw') return v;
            return async (...args: unknown[]) => {
              const n = await (v as (...a: unknown[]) => Promise<number>)(
                ...args
              );
              rounds.push(n);
              return n;
            };
          },
        }),
        [project],
        NOW,
        15,
        0
      );
    });
    expect({ resolved, reads, rounds }).toEqual({
      resolved: 40,
      reads: 1,
      rounds: [15, 15, 10],
    });
    expect(await openLeft()).toBe(500);
  }, 60_000);

  it('after a read that ran out of time the projects that follow are closed too', async () => {
    await newTables();
    await build(5, 10);
    const next = 'r1stats-second';
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
      SELECT 'second-' || g, '${next}', 'ADV-1', 'npm', 'gone-' || g, '1.0.0' FROM generate_series(1, 20) g`);
    let first = true;
    const resolved = await inTransaction('30s', tx =>
      resolveVanishedFindings(
        withReads(tx, (_text, _values, go) => {
          if (!first) return go();
          first = false;
          return tx.$queryRawUnsafe('SELECT pg_sleep(5)'); // the first read reaches the limit
        }),
        [next, project],
        NOW,
        15,
        300
      )
    );
    expect(resolved).toBe(40 + 20);
    expect(await openLeft()).toBe(5);
  }, 60_000);

  it('after a read that ran out of time every read that follows is a full join, in the next projects too', async () => {
    await newTables();
    await build(5, 10);
    await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
      SELECT p || g, p, 'ADV-1', 'npm', 'gone-' || g, '1.0.0'
      FROM (VALUES ('r1stats-second'), ('r1stats-third')) x(p), generate_series(1, 20) g`);
    const full: boolean[] = [];
    await inTransaction('30s', tx =>
      resolveVanishedFindings(
        withReads(tx, (text, _values, go) => {
          full.push(text.includes('FULL JOIN'));
          return full.length === 1
            ? tx.$queryRawUnsafe('SELECT pg_sleep(5)') // the first read reaches the limit
            : go();
        }),
        [project, 'r1stats-second', 'r1stats-third'],
        NOW,
        15,
        300
      )
    );
    // each project waiting for the limit again would add 1.5 s to the one transaction of up to 50 projects
    expect(full).toEqual([false, true, true, true]);
    expect(await openLeft()).toBe(5);
  }, 60_000);

  it.each([
    { name: 'no head', sets: 0 },
    { name: 'one set', sets: 1 },
    { name: 'seven sets', sets: 7 },
  ])(
    'the full join closes exactly what the usual read does, over many rounds: $name',
    async ({ sets }) => {
      const declared = 1;
      await newTables();
      await run(`INSERT INTO ${s('component_sets')} (id, "projectId", digest, "componentCount")
        SELECT 'set-' || j, '${project}', md5(j::text), ${declared} FROM generate_series(1, ${sets}) j`);
      await run(`INSERT INTO ${s('dependency_snapshots')} (id, "projectId", "componentSetId", ref, "lockfileKind")
        SELECT 'snap-' || j, '${project}', 'set-' || j, 'ref-' || j, 'pnpm-lock' FROM generate_series(1, ${sets}) j`);
      // two heads on every set, so a set is named twice
      await run(`INSERT INTO ${s('project_ref_heads')} ("projectId", ref, "snapshotId")
        SELECT '${project}', 'ref-' || j || '-' || k, 'snap-' || j FROM generate_series(1, ${sets}) j, generate_series(1, 2) k`);
      // version v of a package is in set j when v % (j + 2) = 0: some are in several sets, some in the last one only
      await run(`INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
        SELECT 'set-' || j, CASE WHEN v % 5 = 0 THEN 'PyPI' ELSE 'npm' END, 'pkg-' || (v % 11), v::text
        FROM generate_series(1, ${sets}) j, generate_series(1, 400) v WHERE v % (j + 2) = 0`);
      // near misses in every head: the same name and version in another ecosystem, and the same version of another name.
      // The findings below have both, and no head has those
      if (sets > 0)
        await run(`INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
          SELECT 'set-' || j, x.e, x.n, '9.9.9' FROM generate_series(1, ${sets}) j, (VALUES ('npm', 'twin'), ('PyPI', 'twin-2')) x(e, n)`);
      await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version)
        SELECT 'twin-' || x.e || x.n, '${project}', 'ADV-2', x.e, x.n, '9.9.9'
        FROM (VALUES ('npm', 'twin'), ('PyPI', 'twin'), ('npm', 'twin-2'), ('PyPI', 'twin-2'), ('npm', 'twin-3')) x(e, n)`);
      // a set of another project that has everything: it must not keep a finding open
      await run(`INSERT INTO ${s('set_components')} ("componentSetId", ecosystem, name, version)
        SELECT 'other', CASE WHEN v % 5 = 0 THEN 'PyPI' ELSE 'npm' END, 'pkg-' || (v % 11), v::text FROM generate_series(1, 400) v`);
      // the same version under three advisories; one in thirteen is resolved already; and another project's findings
      for (const owner of [project, 'r1stats-other'])
        await run(`INSERT INTO ${s('project_findings')} (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
          SELECT '${owner}-' || a || '-' || v, '${owner}', 'ADV-' || a, CASE WHEN v % 5 = 0 THEN 'PyPI' ELSE 'npm' END,
            'pkg-' || (v % 11), v::text, CASE WHEN v % 13 = 0 THEN timestamp '2001-01-01' END
          FROM generate_series(1, 3) a, generate_series(1, 400) v`);
      const ids = async (where: string) =>
        (
          await db.$queryRawUnsafe<Array<{ id: string }>>(
            `SELECT f.id FROM ${s('project_findings')} f WHERE ${where} ORDER BY f.id`
          )
        ).map(r => r.id);
      const expected =
        await ids(`f."projectId" = '${project}' AND f."resolvedAt" IS NULL AND NOT EXISTS (
          SELECT 1 FROM ${s('project_ref_heads')} h JOIN ${s('dependency_snapshots')} n ON n.id = h."snapshotId"
          JOIN ${s('set_components')} c ON c."componentSetId" = n."componentSetId"
          WHERE h."projectId" = f."projectId" AND c.ecosystem = f.ecosystem AND c.name = f.name AND c.version = f.version)`);
      expect(expected.length).toBeGreaterThan(300); // several rounds of 70
      expect(expected.filter(id => id.startsWith('twin-')).length).toBe(
        sets > 0 ? 3 : 5
      );

      const copy = `${schema}.usual`;
      await run(
        `CREATE TABLE ${copy} AS SELECT * FROM ${s('project_findings')}`
      );
      const closed = async (readTimeoutMs?: number) => {
        const rounds: string[][] = [];
        await inTransaction('30s', tx =>
          resolveVanishedFindings(
            withReads(tx, async (_text, _values, go) => {
              const rows = (await go()) as Array<{ id: string }>;
              rounds.push(rows.map(r => r.id));
              return rows;
            }),
            [project],
            NOW,
            70,
            readTimeoutMs
          )
        );
        return rounds;
      };
      const usual = await closed();
      await run(`TRUNCATE ${s('project_findings')}`);
      await run(`INSERT INTO ${s('project_findings')} SELECT * FROM ${copy}`);
      await run(`DROP TABLE ${copy}`);
      const full = await closed(0);

      expect(usual.length).toBeGreaterThan(4);
      expect(full).toEqual([usual.flat()]); // the same rows in the same order, in one read
      expect(full.flat().sort()).toEqual([...expected].sort());
      expect(
        await ids(
          `f."resolvedAt" = timestamp '${NOW.toISOString().slice(0, 19)}'`
        )
      ).toEqual(expected);
    },
    60_000
  );
});

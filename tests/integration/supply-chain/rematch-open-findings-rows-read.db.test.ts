// @vitest-environment node
/**
 * SEC-13, by the rows a page reads and not by the node names of its plan: project A has 30 open findings of the
 * batch's advisories and project B 24,000 of the same advisories. The page of A (the new read, a keyset inside one
 * project) reads rows of A only, and a Sort in its plan (the planner may choose one when the advisories are few) has
 * at most A's matches as its input. The earlier read (a keyset over all projects, written out below as it was) goes on
 * into B for the rest of its 1,000 rows. Default planner settings, after ANALYZE.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-findings-rows-read.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { openFindingsPage } from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const A_OPEN = 30;
const A_RESOLVED = 10;
const B_OPEN = 24_000;
const B_RESOLVED = 24_000;
const ADVISORIES = 6;

interface PlanNode {
  'Node Type': string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const isTableScan = (type: string): boolean =>
  /Scan$/.test(type) && type !== 'Bitmap Index Scan' && type !== 'CTE Scan';

/** Rows a plan reads from the table: what each scan node returns or filters out (index entries are not counted). */
const rowsRead = (node: PlanNode): number => {
  const own = isTableScan(node['Node Type'])
    ? (node['Actual Rows'] +
        (node['Rows Removed by Filter'] ?? 0) +
        (node['Rows Removed by Index Recheck'] ?? 0)) *
      node['Actual Loops']
    : 0;
  return own + (node.Plans ?? []).reduce((n, c) => n + rowsRead(c), 0);
};

/** The largest input of a Sort or Incremental Sort in the plan (0 when there is none). */
const sortInput = (node: PlanNode): number => {
  const own = /Sort$/.test(node['Node Type'])
    ? (node.Plans ?? []).reduce(
        (n, c) => n + c['Actual Rows'] * c['Actual Loops'],
        0
      )
    : 0;
  return Math.max(own, ...(node.Plans ?? []).map(sortInput));
};

type Explained = Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;

describe.skipIf(!url)('re-match R2 read: the rows a page reads', () => {
  let db: PrismaClient;
  let teamId: string;
  let a: string;
  let b: string;
  const stamp = Date.now();
  const advisoryIds = Array.from(
    { length: ADVISORIES },
    (_, i) => `GHSA-rows-${stamp}-${i}`
  );

  /** The read as it was before SEC-13 (main at 891e5d19), at the first page. */
  const OLD = `
    SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
    WHERE "advisoryId" = ANY($1::text[]) AND "resolvedAt" IS NULL
      AND ("projectId", "advisoryId", ecosystem, name, version) > ('', '', '', '', '')
    ORDER BY "projectId", "advisoryId", ecosystem, name, version LIMIT 1000`;

  const explainOld = async () => {
    const rows = await db.$queryRawUnsafe<Explained>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${OLD}`,
      advisoryIds
    );
    return rows[0]!['QUERY PLAN'][0]!.Plan;
  };

  /** The new read, explained: the statement the function sends, through a client that explains it. */
  const explainNew = async () => {
    const explaining = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$queryRaw') {
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.reduce(
            (sql, part, i) => sql + (i === 0 ? '' : '$' + i) + part,
            ''
          );
          return target.$queryRawUnsafe(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
            ...values
          );
        };
      },
    }) as unknown as PrismaClient;
    const rows = (await openFindingsPage(explaining, a, advisoryIds, {
      advisoryId: '',
      ecosystem: '',
      name: '',
      version: '',
    })) as unknown as Explained;
    return rows[0]!['QUERY PLAN'][0]!.Plan;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    teamId = (
      await db.team.create({
        data: { name: `rows-${stamp}`, slug: `rows-${stamp}` },
      })
    ).id;
    const ids: string[] = [];
    for (const n of ['x', 'y'])
      ids.push(
        (
          await db.supplyChainProject.create({
            data: { teamId, name: `${n}-${stamp}`, slug: `${n}-${stamp}` },
          })
        ).id
      );
    // A sorts before B: the old read reaches B after A's rows
    [a, b] = ids.sort() as [string, string];
    for (const id of advisoryIds)
      await db.osvAdvisory.create({
        data: {
          id,
          modified: new Date(),
          isMalicious: false,
          aliases: [],
          raw: {},
        },
      });
    const insert = (
      project: string,
      count: number,
      resolved: boolean,
      label: string
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
         SELECT gen_random_uuid()::text, $1, ($2::text[])[1 + (g % ${ADVISORIES})], 'npm', $5::text || g, '1.0.' || g,
                CASE WHEN $3::boolean THEN now() END
         FROM generate_series(0, $4::int - 1) g`,
        project,
        advisoryIds,
        resolved,
        count,
        label
      );
    await insert(a, A_OPEN, false, 'rows-pkg-');
    await insert(a, A_RESOLVED, true, 'rows-old-');
    await insert(b, B_OPEN, false, 'rows-pkg-');
    await insert(b, B_RESOLVED, true, 'rows-old-');
    await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('the page of the small project reads its own rows only, and sorts at most its matches', async () => {
    const plan = await explainNew();
    expect(plan['Actual Rows']).toBe(A_OPEN);
    expect(rowsRead(plan)).toBeLessThanOrEqual(A_OPEN + A_RESOLVED);
    expect(sortInput(plan)).toBeLessThanOrEqual(A_OPEN);
    expect(b).not.toBe(a);
  });

  it('the same bounds fail for the earlier read: it goes on into the large project', async () => {
    const plan = await explainOld();
    // 1,000 rows: the 30 of A and 970 of B
    expect(plan['Actual Rows']).toBe(1000);
    expect(rowsRead(plan)).toBeGreaterThan(A_OPEN + A_RESOLVED);
  });
});

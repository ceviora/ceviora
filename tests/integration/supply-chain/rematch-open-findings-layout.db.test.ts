// @vitest-environment node
/**
 * SEC-13 (decision 01a26308): the page read of the re-match (`openFindingsPage`) goes through the unique index from the
 * cursor on, in a table whose physical layout is not the key order. The plan test next to this one builds its table by
 * inserting the project's rows in a row, which hides three ways the statement can go wrong. Here the layout is built on
 * purpose, in this order: dead rows (inserted and deleted), the project's open rows, VACUUM (the free space of the dead
 * rows is reused by what comes next), then the resolved rows, the rows of other projects and the rest of the table.
 *
 *   (a) the plan has no `advisoryId_idx`, and the rows read are at most the open findings of the project (the old
 *       statement and a cursor that does not start at `projectId` read the other projects' rows through that index);
 *   (b) a middle page reads a bounded number of shared buffers. This catches only the plan that walks the btree from
 *       the start of the project at every page; with the project as an equality the plan depends on where the
 *       project's id sorts, and the plan that reads through (projectId, resolvedAt) and sorts stays under the bound
 *       (that one is caught by (c));
 *   (c) with some rows of other projects after the project in id order, the rows read are still at most the open
 *       findings (with `>` for the cursor, the planner estimates the range by `projectId` alone and misjudges it).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-findings-layout.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  openFindingsPage,
  type FindingKeyInProject,
} from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const OPEN = 20_000;
const RESOLVED = 24_000;
const ADVISORIES = 4;
const BACKGROUND_PROJECTS = 20;
const BACKGROUND_ROWS = 20_000;
const DEAD = 40_000;
const TAIL = 1_000;
/** A middle page of the project, measured at about 275 buffers with the statement of the code; a btree walk from the start of the project per page reads 700 to 970, the sorting plan 350 to 450 (caught by (c), not here) */
const BUFFER_BOUND = 500;
const START: FindingKeyInProject = {
  advisoryId: '',
  ecosystem: '',
  name: '',
  version: '',
};

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}
type Explained = Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;

/** The rows the scans of project_findings in an EXPLAIN (ANALYZE) plan went over (returned and filtered out). */
const rowsRead = (node: PlanNode): number =>
  (node['Relation Name'] === 'project_findings'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
      (node['Actual Loops'] ?? 1)
    : 0) + (node.Plans ?? []).reduce((sum, n) => sum + rowsRead(n), 0);

const nodeTypes = (node: PlanNode): string[] => [
  node['Node Type'],
  ...(node.Plans ?? []).flatMap(nodeTypes),
];

const indexNames = (node: PlanNode): string[] => [
  ...(node['Index Name'] ? [node['Index Name']] : []),
  ...(node.Plans ?? []).flatMap(indexNames),
];

describe.skipIf(!url)(
  're-match R2 page read: the plan does not depend on the layout of the table',
  () => {
    let db: PrismaClient;
    let teamId: string;
    const stamp = Date.now();
    // Explicit ids: the id order is what the cursor and the range are about. The background projects sort before the
    // project, the tail project after it.
    const backgroundIds = Array.from(
      { length: BACKGROUND_PROJECTS },
      (_, i) => `plt-layout-${stamp}-a${String(i).padStart(2, '0')}`
    );
    const projectId = `plt-layout-${stamp}-b`;
    const otherId = `plt-layout-${stamp}-b-resolved`;
    const junkId = `plt-layout-${stamp}-junk`;
    const tailId = `plt-layout-${stamp}-c`;
    const backgroundAdvisory = `GHSA-lay-${stamp}-bg`;
    const junkAdvisory = `GHSA-lay-${stamp}-junk`;
    const advisoryIds = Array.from(
      { length: ADVISORIES },
      (_, i) => `GHSA-lay-${stamp}-${i}`
    );
    const middle: FindingKeyInProject = {
      advisoryId: advisoryIds[2]!,
      ecosystem: 'npm',
      name: 'lay-pkg-5',
      version: '1.0.5',
    };

    /** The same client, but the query a function sends is explained instead of run (the real SQL, the real values). */
    const explaining = () =>
      new Proxy(db, {
        get(target, prop) {
          if (prop !== '$queryRaw') {
            const v = Reflect.get(target, prop) as unknown;
            return typeof v === 'function' ? v.bind(target) : v;
          }
          return async (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => {
            const text = strings.reduce(
              (sql, part, i) => sql + (i === 0 ? '' : `$${i}`) + part,
              ''
            );
            return target.$queryRawUnsafe(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
              ...values
            );
          };
        },
      }) as unknown as PrismaClient;

    const analyzed = async (after: FindingKeyInProject): Promise<PlanNode> => {
      const rows = (await openFindingsPage(
        explaining(),
        projectId,
        advisoryIds,
        after
      )) as unknown as Explained;
      return rows[0]!['QUERY PLAN'][0]!.Plan;
    };

    const insertRows = (
      project: string,
      advisories: string[],
      count: number,
      resolved: boolean,
      label: string
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
         SELECT gen_random_uuid()::text, $1, ($2::text[])[1 + (g % $3::int)], 'npm', $4::text || g, '1.0.' || g,
                CASE WHEN $5::boolean THEN now() END
         FROM generate_series(0, $6::int - 1) g`,
        project,
        advisories,
        advisories.length,
        label,
        resolved,
        count
      );

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `lay-${stamp}`, slug: `lay-${stamp}` },
        })
      ).id;
      for (const id of [...backgroundIds, projectId, otherId, junkId, tailId])
        await db.supplyChainProject.create({
          data: { id, teamId, name: id, slug: id },
        });
      for (const id of [...advisoryIds, backgroundAdvisory, junkAdvisory])
        await db.osvAdvisory.create({
          data: {
            id,
            modified: new Date(),
            isMalicious: false,
            aliases: [],
            raw: {},
          },
        });
      // 1. dead rows: inserted and deleted, so that the space they took is free after the VACUUM below
      await insertRows(junkId, [junkAdvisory], DEAD, false, 'lay-junk-');
      await db.projectFinding.deleteMany({ where: { projectId: junkId } });
      // 2. the open findings of the project
      await insertRows(projectId, advisoryIds, OPEN, false, 'lay-pkg-');
      // 3. VACUUM: what is inserted next goes to the free space at the start of the table, before the open rows
      await db.$executeRawUnsafe('VACUUM project_findings');
      // 4. the rest: the project's resolved rows, another project's resolved rows, and the background of the table
      // (a table of a few tens of thousands of rows is cheaper to read whole than by any index)
      await insertRows(projectId, advisoryIds, RESOLVED, true, 'lay-old-');
      await insertRows(otherId, advisoryIds, RESOLVED, true, 'lay-pkg-');
      for (const id of backgroundIds)
        await insertRows(
          id,
          [backgroundAdvisory],
          BACKGROUND_ROWS,
          false,
          'lay-bg-'
        );
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 180_000);

    afterAll(async () => {
      if (!db) return;
      await db.projectFinding.deleteMany({
        where: {
          advisoryId: {
            in: [...advisoryIds, backgroundAdvisory, junkAdvisory],
          },
        },
      });
      await db.osvAdvisory.deleteMany({
        where: {
          id: { in: [...advisoryIds, backgroundAdvisory, junkAdvisory] },
        },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('(a) does not use the advisory index, and reads at most the open findings of the project', async () => {
      for (const after of [START, middle]) {
        const plan = await analyzed(after);
        expect(indexNames(plan)).not.toContain(
          'project_findings_advisoryId_idx'
        );
        expect(rowsRead(plan)).toBeLessThanOrEqual(OPEN);
      }
    });

    it('(b) reads a bounded number of buffers for a page in the middle of the project', async () => {
      const plan = await analyzed(middle);
      const buffers =
        (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);
      expect(buffers).toBeGreaterThan(0);
      expect(buffers).toBeLessThanOrEqual(BUFFER_BOUND);
    });

    it('(c) still reads at most the open findings of the project when other projects have rows after it', async () => {
      await insertRows(tailId, [backgroundAdvisory], TAIL, false, 'lay-tail-');
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
      for (const after of [START, middle]) {
        const plan = await analyzed(after);
        // With `>` the planner goes over the open findings of the project through (projectId, resolvedAt) and sorts them
        // (exactly OPEN rows read, so the bound alone does not tell it from the right plan): no Sort is the check
        expect(nodeTypes(plan).join(' > ')).not.toMatch(/Sort/);
        expect(rowsRead(plan)).toBeLessThanOrEqual(OPEN);
      }
    });
  }
);

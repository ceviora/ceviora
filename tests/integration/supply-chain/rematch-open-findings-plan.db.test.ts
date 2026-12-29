// @vitest-environment node
/**
 * SEC-13: the R2 read of the re-match (`openFindingsPage`) is a keyset inside one project, in unique key order. With
 * the default planner settings, after ANALYZE, a page reads at most the open findings of that project (it may sort
 * them: that is the accepted remainder for a project with up to 20,000 of them), never those of other projects or the
 * whole table. (The earlier read was a keyset over all projects: for a project with many open findings the planner read
 * all of them through (projectId, resolvedAt) and sorted them again for each page.)
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-findings-plan.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  openFindingProjectsPage,
  openFindingsPage,
  type FindingKeyInProject,
} from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// At most `pairReadAbove` (20,000): a project with more is never read with the list in production
const OPEN = 20_000;
const RESOLVED = 24_000;
const ADVISORIES = 4;
const START: FindingKeyInProject = {
  advisoryId: '',
  ecosystem: '',
  name: '',
  version: '',
};

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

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

describe.skipIf(!url)(
  're-match R2 read: bounded by the project, whatever the table',
  () => {
    let db: PrismaClient;
    let teamId: string;
    let projectId: string;
    let otherId: string;
    const stamp = Date.now();
    const backgroundAdvisory = `GHSA-plan-${stamp}-bg`;
    const advisoryIds = Array.from(
      { length: ADVISORIES },
      (_, i) => `GHSA-plan-${stamp}-${i}`
    );

    /** The same client, but the query a function sends is explained instead of run (the real SQL, the real values). */
    const explaining = (analyze = false) =>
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
              `EXPLAIN (${analyze ? 'ANALYZE, ' : ''}FORMAT JSON) ${text}`,
              ...values
            );
          };
        },
      }) as unknown as PrismaClient;

    const planOf = async (after: FindingKeyInProject): Promise<string[]> => {
      const rows = (await openFindingsPage(
        explaining(),
        projectId,
        advisoryIds,
        after
      )) as unknown as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
      return nodeTypes(rows[0]!['QUERY PLAN'][0]!.Plan);
    };

    const analyzed = async (after: FindingKeyInProject): Promise<PlanNode> => {
      const rows = (await openFindingsPage(
        explaining(true),
        projectId,
        advisoryIds,
        after
      )) as unknown as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
      return rows[0]!['QUERY PLAN'][0]!.Plan;
    };

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `plan-${stamp}`, slug: `plan-${stamp}` },
        })
      ).id;
      projectId = (
        await db.supplyChainProject.create({
          data: { teamId, name: `big-${stamp}`, slug: `big-${stamp}` },
        })
      ).id;
      otherId = (
        await db.supplyChainProject.create({
          data: { teamId, name: `other-${stamp}`, slug: `other-${stamp}` },
        })
      ).id;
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
      // `projectId` has OPEN open findings and RESOLVED resolved ones of the advisories; another project has resolved
      // ones only (a different project must not show up in the pages of the first)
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
      await insert(projectId, OPEN, false, 'plan-pkg-');
      await insert(projectId, RESOLVED, true, 'plan-old-');
      await insert(otherId, RESOLVED, true, 'plan-pkg-');
      // The rest of the table: a table of a few tens of thousands of rows is cheaper to read whole (a Seq Scan and a Sort)
      // than by any index, which says nothing about a table of the size of production. 400,000 findings of 20 other
      // projects, of another advisory (the project that the read is for has none of it)
      await db.osvAdvisory.create({
        data: {
          id: backgroundAdvisory,
          modified: new Date(),
          isMalicious: false,
          aliases: [],
          raw: {},
        },
      });
      for (let i = 0; i < 20; i++) {
        const background = await db.supplyChainProject.create({
          data: { teamId, name: `bg${i}-${stamp}`, slug: `bg${i}-${stamp}` },
        });
        await db.$executeRawUnsafe(
          `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version)
           SELECT gen_random_uuid()::text, $1, $2, 'npm', 'plan-bg-' || g, '1.0.' || g
           FROM generate_series(0, 19999) g`,
          background.id,
          backgroundAdvisory
        );
      }
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 120_000);

    afterAll(async () => {
      if (!db) return;
      await db.projectFinding.deleteMany({
        where: { advisoryId: { in: [...advisoryIds, backgroundAdvisory] } },
      });
      await db.osvAdvisory.deleteMany({
        where: { id: { in: [...advisoryIds, backgroundAdvisory] } },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('does not read the table whole, at the first page and at a later one', async () => {
      const first = await planOf(START);
      const later = await planOf({
        advisoryId: advisoryIds[2]!,
        ecosystem: 'npm',
        name: 'plan-pkg-5',
        version: '1.0.5',
      });
      for (const plan of [first, later]) {
        // The planner may sort the project's own rows (an Incremental Sort over the (projectId, resolvedAt) index, which
        // has the project as an equality, or a top-N Sort of its matches): that is bounded by the project's open findings,
        // which the next test measures, and a project with more than 20,000 is not read this way (rematch-open-findings-
        // pair-read.db.test.ts asserts that no Sort is in those pages). What is ruled out is reading the whole table.
        expect(plan.join(' > ')).not.toMatch(/Seq Scan/);
        expect(plan).toContain('Limit');
      }
    });

    it('goes over at most as many rows as the project has open findings for a page, not the rows of other projects', async () => {
      // OPEN open findings of the project, RESOLVED resolved ones of it and RESOLVED of another project are in the table
      for (const after of [
        START,
        {
          advisoryId: advisoryIds[2]!,
          ecosystem: 'npm',
          name: 'plan-pkg-5',
          version: '1.0.5',
        },
      ])
        expect(rowsRead(await analyzed(after))).toBeLessThanOrEqual(OPEN);
    });

    it('reads all the open findings of the project once, in unique key order, in pages of at most 1000', async () => {
      const seen: string[] = [];
      let after = START;
      let pages = 0;
      for (;;) {
        const page = await openFindingsPage(db, projectId, advisoryIds, after);
        pages++;
        expect(page.length).toBeLessThanOrEqual(1000);
        expect(page.every(f => f.projectId === projectId)).toBe(true);
        for (const f of page)
          seen.push(`${f.advisoryId}|${f.ecosystem}|${f.name}|${f.version}`);
        if (page.length < 1000) break;
        after = page[page.length - 1]!;
      }
      expect(seen).toHaveLength(OPEN);
      expect(new Set(seen).size).toBe(OPEN);
      expect(pages).toBe(OPEN / 1000 + 1);
      // The keyset never goes back: within an advisory the names come in the database's order, so check that each
      // advisory's rows are contiguous and in the advisory order
      const advisoryOrder = seen.map(s => s.split('|')[0]!);
      expect(advisoryOrder).toEqual([...advisoryOrder].sort());
    });

    it('lists the project that has open findings, and not the one that has resolved ones only', async () => {
      const found = await openFindingProjectsPage(db, advisoryIds, '');
      const ids = found.map(p => p.projectId);
      expect(ids).toContain(projectId);
      expect(ids).not.toContain(otherId);
      // after the project: it is not listed again
      const next = await openFindingProjectsPage(db, advisoryIds, projectId);
      expect(next.map(p => p.projectId)).not.toContain(projectId);
    });
  }
);

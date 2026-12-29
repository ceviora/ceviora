// @vitest-environment node
/**
 * The group read of the re-match (`openFindingsOfProjects`) reads each project through the partial index
 * `project_findings_open_key` and is bounded by the batch, not by the project: it does not go over a project's open
 * findings outside the batch and does not gather and sort the batch's open findings of a big project. The numbers are
 * rows read in this file's table, with a batch of 200 advisories.
 *
 * - xt: 20,000 open findings of the batch's first 4 advisories and 100,000 open ones of 20 advisories that sort before
 *   the batch's. The statement before the index read all the 120,000 rows (the unique index in order, the advisory as a
 *   Filter); read through the index with the advisory as a condition it gathers and sorts the 20,000 of the batch.
 * - big: 60,000 open findings spread over 50 of the batch's advisories (gathered and sorted: 60,000 rows).
 * - s2: 100,000 resolved findings of the batch's advisories and 20 open ones.
 * - 10 small projects of 20 open findings each, read in one group with s2 (one statement for the group).
 *
 * Only what holds on every fresh database is asserted. A big project is read by the index and by a bounded number of
 * rows. A group of small projects is held to a bound on the rows read only on a table that is clustered by
 * `advisoryId_idx` (see the last test): there the planner can read that index for a `LIMIT` and filter by project, and
 * a statement that lets it does (5 million rows for the group). On an unclustered table of this size the plan of a
 * small project is not stable (an index that leads with projectId, or `advisoryId_idx` with the project as a Filter,
 * about one fresh database in three; see rematch-open-key-index.db.test.ts), so the other tests of the group only
 * compare the rows. The table around them is 10 projects of 20,000 open findings of another advisory, so that it has
 * the size at which the planner stops reading it whole.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-group-read-open-key.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { openFindingsOfProjects } from '@/app/lib/supply-chain/rematch';
import {
  explainingClient,
  planNodesOf,
  rowsReadOf,
  type PlanNode,
} from './plan-test-helpers';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const INDEX = 'project_findings_open_key';
const BATCH_SIZE = 200;
const BACKGROUND_PROJECTS = 10;
/**
 * The most a big project can cost here: the gate (3 * batch + 1 = 601 rows), then the probe of the first advisory, which
 * reads a page and one row (1,001) in index order, or, when the planner reads that advisory's open rows as a bitmap and
 * sorts them, all of them (5,000 for xt, 1,200 for big). Reading the batch's open rows of the project whole is 20,000
 * (xt) and 60,000 (big), so the bound tells the two statements apart.
 */
const BIG_PROJECT_ROWS_READ = 6_000;
const SMALL_PROJECTS = 10;

describe.skipIf(!url)(
  'openFindingsOfProjects on project_findings_open_key',
  () => {
    let db: PrismaClient;
    let teamId: string | undefined;
    const stamp = Date.now();
    const prefix = `gro-${stamp}-`;
    // the batch's advisories b-000 .. b-199; a-00 .. a-19 sort before them, bg is the background
    const batch = Array.from(
      { length: BATCH_SIZE },
      (_, i) => `${prefix}b-${String(i).padStart(3, '0')}`
    );
    const outside = Array.from(
      { length: 20 },
      (_, i) => `${prefix}a-${String(i).padStart(2, '0')}`
    );
    const backgroundAdvisory = `${prefix}bg`;
    const ids: Record<string, string> = {};
    const smallIds: string[] = [];

    const analyzing = explainingClient(() => db, { analyze: true });

    /** The scans of the table that ran (a branch that did not run has no loops). */
    const scans = (rows: unknown): PlanNode[] =>
      planNodesOf(rows).filter(
        n =>
          n['Relation Name'] === 'project_findings' &&
          (n['Actual Loops'] ?? 0) > 0
      );

    /** `count` rows of `advisories` (round robin), open or resolved. */
    const insert = (
      project: string,
      advisories: string[],
      count: number,
      resolved: boolean,
      label: string
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
       SELECT gen_random_uuid()::text, $1, ($2::text[])[1 + g % cardinality($2::text[])], 'npm', $5::text || g, '1.0.' || g,
              CASE WHEN $3::boolean THEN now() END
       FROM generate_series(0, $4::int - 1) g`,
        project,
        advisories,
        resolved,
        count,
        label
      );

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `gro-${stamp}`, slug: `gro-${stamp}` },
        })
      ).id;
      const project = async (name: string) =>
        (
          await db.supplyChainProject.create({
            data: {
              teamId: teamId!,
              name: `${name}-${stamp}`,
              slug: `${name}-${stamp}`,
            },
          })
        ).id;
      for (const id of [...batch, ...outside, backgroundAdvisory])
        await db.osvAdvisory.create({
          data: {
            id,
            modified: new Date(),
            isMalicious: false,
            aliases: [],
            raw: {},
          },
        });
      ids['xt'] = await project('xt');
      await insert(ids['xt'], batch.slice(0, 4), 20_000, false, 'xt-');
      await insert(ids['xt'], outside, 100_000, false, 'xt-out-');
      ids['big'] = await project('big');
      await insert(ids['big'], batch.slice(0, 50), 60_000, false, 'big-');
      ids['s2'] = await project('s2');
      await insert(ids['s2'], batch.slice(0, 4), 100_000, true, 's2-old-');
      await insert(ids['s2'], batch.slice(0, 1), 20, false, 's2-');
      for (let i = 0; i < SMALL_PROJECTS; i++) {
        const id = await project(`small${i}`);
        smallIds.push(id);
        await insert(id, batch.slice(0, 10), 20, false, 'small-');
      }
      for (let i = 0; i < BACKGROUND_PROJECTS; i++)
        await insert(
          await project(`bg${i}`),
          [backgroundAdvisory],
          20_000,
          false,
          'bg-'
        );
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 180_000);

    afterAll(async () => {
      // Nothing to clean up when beforeAll failed before the team was made (db may exist, the team does not)
      if (!db || !teamId) return;
      await db.projectFinding.deleteMany({
        where: { project: { teamId } },
      });
      await db.osvAdvisory.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      // The table held about 600,000 rows of this file: leave it as it was found (no dead rows and a fresh ANALYZE), so
      // that the plan tests of the files that run after this one do not see a bloated table. This locks the table and
      // rewrites it, so it assumes a throwaway database (the one these tests are set up with)
      await db.$executeRawUnsafe('VACUUM (FULL, ANALYZE) project_findings');
      await db.$disconnect();
    }, 120_000);

    it.each(['xt', 'big'])(
      'reads the big project %s through the partial index, in a number of rows that does not depend on its size',
      async name => {
        const explained = await openFindingsOfProjects(
          analyzing,
          [ids[name]!],
          batch
        );
        const nodes = scans(explained);
        expect(nodes.length).toBeGreaterThan(0);
        // every index that ran is the partial one (a bitmap heap scan has no index of its own, its bitmap index scan
        // has), not the unique index, not advisoryId_idx; and no Seq Scan
        const indexes = planNodesOf(explained)
          .filter(n => (n['Actual Loops'] ?? 0) > 0 && n['Index Name'])
          .map(n => n['Index Name']);
        expect(indexes.length).toBeGreaterThan(0);
        expect(new Set(indexes)).toEqual(new Set([INDEX]));
        expect(nodes.map(n => n['Node Type'])).not.toContain('Seq Scan');
        expect(rowsReadOf(nodes, 'project_findings')).toBeLessThanOrEqual(
          BIG_PROJECT_ROWS_READ
        );
        // the real rows: a page and one row more (the caller reads the project alone when it gets more than a page)
        expect(
          await openFindingsOfProjects(db, [ids[name]!], batch)
        ).toHaveLength(1001);
      }
    );

    it('returns the open rows of a project with 100,000 resolved ones', async () => {
      // Rows read are not asserted here: for a project that is small by its open rows the plan varies with the
      // statistics of a table of this size (see the header). The clustered table below asserts them.
      const rows = await openFindingsOfProjects(db, [ids['s2']!], batch);
      expect(rows).toHaveLength(20);
      expect(new Set(rows.map(r => r.advisoryId))).toEqual(new Set([batch[0]]));
    });

    it('returns, for a group of small projects with one that has many resolved rows, the same rows as the ANY read', async () => {
      // Rows read are not asserted here either (see the test above): the rows are.
      const group = [ids['s2']!, ...smallIds];
      const rows = await openFindingsOfProjects(db, group, batch);
      const expected = await db.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM project_findings
       WHERE "projectId" = ANY($1::text[]) AND "advisoryId" = ANY($2::text[]) AND "resolvedAt" IS NULL`,
        group,
        batch
      );
      expect(rows).toHaveLength(20 + SMALL_PROJECTS * 20);
      expect(rows.map(r => r.id).sort()).toEqual(
        expected.map(r => r.id).sort()
      );
    });

    it('reads a group of small projects in a bounded number of rows when the table is clustered by advisoryId_idx', async () => {
      // Clustered by advisoryId, the planner expects a LIMIT read through advisoryId_idx to stop early and may read the
      // whole table for each project of the group (480,000 rows a project here); that is not a matter of statistics.
      await db.$executeRawUnsafe(
        'CLUSTER project_findings USING "project_findings_advisoryId_idx"'
      );
      try {
        await db.$executeRawUnsafe('ANALYZE project_findings');
        const group = [ids['s2']!, ...smallIds];
        const explained = await openFindingsOfProjects(analyzing, group, batch);
        // the count and the rows of 11 projects of 20 open findings: about 440, and the 100,000 resolved rows of s2 and
        // the 600,000 rows of the table are not read
        expect(
          rowsReadOf(scans(explained), 'project_findings')
        ).toBeLessThanOrEqual(2_000);
        const rows = await openFindingsOfProjects(db, group, batch);
        expect(rows).toHaveLength(20 + SMALL_PROJECTS * 20);
      } finally {
        await db.$executeRawUnsafe(
          'ALTER TABLE project_findings SET WITHOUT CLUSTER'
        );
      }
    }, 180_000);
  }
);

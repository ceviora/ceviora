// @vitest-environment node
/**
 * The partial index `project_findings_open_key` (open rows only, in unique key order) exists after `prisma db push`,
 * and the page read of one advisory in one project (`openFindingsPageOfAdvisory`) is planned on it, after ANALYZE with
 * the default planner settings. A project with many resolved rows (3,000 open, 150,000 resolved) is read in index
 * order without a Sort, at the first page and at a later one. A project of about 30 rows is not held to that: for so
 * few rows the planner reads it through an index that leads with projectId (this one, or occasionally
 * (projectId, isMalicious, acknowledgedAt)), possibly as a bitmap with a small Sort (it did in about 3 of 20 runs). It is
 * only required to read by an index and to read only that project's own rows, never another project's.
 *
 * The table around them is 10 projects of 20,000 open findings of another advisory (200,000 rows): with a table of a
 * few thousand rows the planner reads it whole (a Seq Scan and a Sort) whatever the indexes, which says nothing about
 * a table of the size of production.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-key-index.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { openFindingsPageOfAdvisory } from '@/app/lib/supply-chain/rematch';
import {
  explainingClient,
  planNodesOf,
  rowsReadOf,
  type PlanNode,
} from './plan-test-helpers';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const INDEX = 'project_findings_open_key';
const SMALL_OPEN = 30;
const BIG_OPEN = 3_000;
const BIG_RESOLVED = 150_000;
const BACKGROUND_PROJECTS = 10;

describe.skipIf(!url)('project_findings_open_key', () => {
  let db: PrismaClient;
  let teamId: string | undefined;
  let smallId: string;
  let bigId: string;
  const stamp = Date.now();
  const advisoryId = `GHSA-okey-${stamp}`;
  const backgroundAdvisory = `GHSA-okey-${stamp}-bg`;

  const explaining = explainingClient(() => db);
  const analyzing = explainingClient(() => db, { analyze: true });

  const planOf = async (
    client: PrismaClient,
    projectId: string,
    after: { ecosystem: string; name: string; version: string }
  ): Promise<PlanNode[]> =>
    planNodesOf(
      await openFindingsPageOfAdvisory(client, projectId, advisoryId, after)
    );

  const insert = (
    project: string,
    advisory: string,
    count: number,
    resolved: boolean,
    label: string
  ) =>
    db.$executeRawUnsafe(
      `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
       SELECT gen_random_uuid()::text, $1, $2, 'npm', $5::text || g, '1.0.' || g,
              CASE WHEN $3::boolean THEN now() END
       FROM generate_series(0, $4::int - 1) g`,
      project,
      advisory,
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
        data: { name: `okey-${stamp}`, slug: `okey-${stamp}` },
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
    smallId = await project('small');
    bigId = await project('big');
    for (const id of [advisoryId, backgroundAdvisory])
      await db.osvAdvisory.create({
        data: {
          id,
          modified: new Date(),
          isMalicious: false,
          aliases: [],
          raw: {},
        },
      });
    await insert(smallId, advisoryId, SMALL_OPEN, false, 'okey-');
    await insert(bigId, advisoryId, BIG_OPEN, false, 'okey-');
    await insert(bigId, advisoryId, BIG_RESOLVED, true, 'okey-old-');
    // The rest of the table (see the header)
    for (let i = 0; i < BACKGROUND_PROJECTS; i++)
      await insert(
        await project(`bg${i}`),
        backgroundAdvisory,
        20_000,
        false,
        'okey-bg-'
      );
    await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
  }, 180_000);

  afterAll(async () => {
    // Nothing to clean up when beforeAll failed before the team was made (db may exist, the team does not)
    if (!db || !teamId) return;
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: [advisoryId, backgroundAdvisory] } },
    });
    await db.osvAdvisory.deleteMany({
      where: { id: { in: [advisoryId, backgroundAdvisory] } },
    });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.team.delete({ where: { id: teamId } });
    // The table held about 350,000 rows of this file: leave it as it was found (no dead rows and a fresh ANALYZE), so
    // that the plan tests of the files that run after this one do not see a bloated table. This locks the table and
    // rewrites it, so it assumes a throwaway database (the one these tests are set up with)
    await db.$executeRawUnsafe('VACUUM (FULL, ANALYZE) project_findings');
    await db.$disconnect();
  }, 120_000);

  it('is a valid partial index of the unique key columns, over the open rows', async () => {
    const rows = await db.$queryRawUnsafe<
      Array<{ indexdef: string; indisvalid: boolean }>
    >(
      `SELECT i.indexdef, x.indisvalid FROM pg_indexes i
       JOIN pg_index x ON x.indexrelid = ('public.' || i.indexname)::regclass
       WHERE i.tablename = 'project_findings' AND i.indexname = $1`,
      INDEX
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisvalid).toBe(true);
    expect(rows[0]!.indexdef).toMatch(
      /USING btree \("projectId", "advisoryId", ecosystem, name, version\) WHERE \("resolvedAt" IS NULL\)$/
    );
  });

  const first = { ecosystem: '', name: '', version: '' };
  const later = { ecosystem: 'npm', name: 'okey-1500', version: '1.0.1500' };

  it.each([
    ['first page', first],
    ['a later page', later],
  ])(
    'a project with many resolved rows, %s: index order on the index, without a Sort',
    async (_name, after) => {
      const nodes = await planOf(explaining, bigId, after);
      const scans = nodes.filter(
        n => n['Relation Name'] === 'project_findings'
      );
      expect(scans.length).toBeGreaterThan(0);
      expect(scans.every(n => n['Index Name'] === INDEX)).toBe(true);
      const types = nodes.map(n => n['Node Type']);
      expect(types).not.toContain('Sort');
      expect(types).not.toContain('Incremental Sort');
    }
  );

  it.each([
    ['first page', first],
    ['a later page', { ...later, name: 'okey-5', version: '1.0.5' }],
  ])(
    'a small project, %s: reads only its own rows, through an index (not the whole table)',
    async (_name, after) => {
      // Which index is the planner's choice for so few rows (this index, or another one of the project: it chose
      // (projectId, isMalicious, acknowledgedAt) in 3 of 20 fresh databases): an Index Scan, or a Bitmap Index Scan
      // under a Bitmap Heap Scan; never a Seq Scan. What is held is below: it reads no row but the project's own.
      const nodes = await planOf(explaining, smallId, after);
      const scans = nodes.filter(
        n => n['Relation Name'] === 'project_findings'
      );
      expect(scans.length).toBeGreaterThan(0);
      for (const scan of scans) {
        if (scan['Node Type'] === 'Bitmap Heap Scan') {
          expect(nodes.some(n => n['Node Type'] === 'Bitmap Index Scan')).toBe(
            true
          );
        } else {
          expect(['Index Scan', 'Index Only Scan']).toContain(
            scan['Node Type']
          );
        }
      }
      // The rows read are the project's open ones at most: a resolved row of the table is not read (the project has none,
      // and the 150,000 of the other one are not in its range)
      const analyzed = await planOf(analyzing, smallId, after);
      expect(rowsReadOf(analyzed, 'project_findings')).toBeLessThanOrEqual(
        SMALL_OPEN
      );
    }
  );
});

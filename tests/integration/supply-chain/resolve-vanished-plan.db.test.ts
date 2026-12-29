// @vitest-environment node
/**
 * SEC-20: the rounds of R1 read a project's vanished findings by a keyset in unique key order, so no round starts again
 * from the first row of the project, and the planner does not read the table from its start (a `Seq Scan` on
 * project_findings with a Nested Loop Anti Join) for a project that is a large share of it. Here the findings that are
 * still in a head come first in the heap and the unique key order, and the vanished ones after them. Default planner
 * settings, after ANALYZE.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/resolve-vanished-plan.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  resolveVanishedFindings,
  withProjectLock,
} from '@/app/lib/supply-chain/findings';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const PRESENT = 60_000;
const VANISHED = 60_000;
const BATCH = 10_000;
const NOW = new Date('2093-03-04T05:06:07Z');

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
/** The rows the scans of project_findings went over (returned and filtered out) in an EXPLAIN (ANALYZE) plan. */
const rowsReadOfFindings = (node: PlanNode): number =>
  (node['Relation Name'] === 'project_findings'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
      (node['Actual Loops'] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, c) => n + rowsReadOfFindings(c), 0);
const seqScansOfFindings = (node: PlanNode): number =>
  (node['Node Type'] === 'Seq Scan' &&
  node['Relation Name'] === 'project_findings'
    ? 1
    : 0) + (node.Plans ?? []).reduce((n, c) => n + seqScansOfFindings(c), 0);

describe.skipIf(!url)('R1 rounds: the plan of a round', () => {
  let db: PrismaClient;
  let teamId: string;
  let project: string;
  const stamp = Date.now();
  const advisoryId = `GHSA-r1plan-${stamp}`;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    teamId = (
      await db.team.create({
        data: { name: `r1plan-${stamp}`, slug: `r1plan-${stamp}` },
      })
    ).id;
    project = (
      await db.supplyChainProject.create({
        data: { teamId, name: `r1plan-${stamp}`, slug: `r1plan-${stamp}` },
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
    await db.$executeRawUnsafe(
      `INSERT INTO component_sets (id, "projectId", digest, "componentCount") VALUES ('cs-${stamp}', $1, md5('${stamp}'), ${PRESENT})`,
      project
    );
    await db.$executeRawUnsafe(`
      INSERT INTO set_components ("componentSetId", ecosystem, name, version)
      SELECT 'cs-${stamp}', 'npm', 'r1plan-' || lpad(g::text, 7, '0'), '1.0.0' FROM generate_series(0, ${PRESENT - 1}) g`);
    await db.$executeRawUnsafe(
      `INSERT INTO dependency_snapshots (id, "projectId", "componentSetId", ref, "lockfileKind") VALUES ('sn-${stamp}', $1, 'cs-${stamp}', 'main', 'pnpm-lock')`,
      project
    );
    await db.$executeRawUnsafe(
      `INSERT INTO project_ref_heads ("projectId", ref, "snapshotId") VALUES ($1, 'main', 'sn-${stamp}')`,
      project
    );
    // present ones first (names 0 .. PRESENT-1), then the vanished ones: the same order in the heap and in the key
    await db.$executeRawUnsafe(
      `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version)
       SELECT gen_random_uuid()::text, $1, $2, 'npm', 'r1plan-' || lpad(g::text, 7, '0'), '1.0.0'
       FROM generate_series(0, ${PRESENT + VANISHED - 1}) g`,
      project,
      advisoryId
    );
    await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    // Every table of the query has statistics (a table without them is planned from its size alone, so a `Seq Scan` on a
    // small one, such as project_ref_heads, is not a sign of anything)
    await db.$executeRawUnsafe(
      'ANALYZE set_components, project_ref_heads, dependency_snapshots, component_sets'
    );
  }, 180_000);

  afterAll(async () => {
    if (!db) return;
    await db.projectFinding.deleteMany({ where: { advisoryId } });
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.$executeRawUnsafe(
      `DELETE FROM component_sets WHERE id = 'cs-${stamp}'`
    );
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('no round reads the table from its start: no Seq Scan on project_findings and a bounded read from round 2 on, and every vanished finding is closed', async () => {
    const plans: PlanNode[] = [];
    const resolved = await withProjectLock(db, project, async tx => {
      const explaining = new Proxy(tx, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== '$queryRaw')
            return typeof v === 'function' ? v.bind(target) : v;
          return async (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => {
            const text = strings.reduce(
              (sql, part, i) => sql + (i === 0 ? '' : '$' + i) + part,
              ''
            );
            const explained = await target.$queryRawUnsafe<
              Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>
            >(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, ...values);
            plans.push(explained[0]!['QUERY PLAN'][0]!.Plan);
            return (v as (...a: unknown[]) => unknown).call(
              target,
              strings,
              ...values
            );
          };
        },
      });
      return resolveVanishedFindings(explaining, [project], NOW, BATCH);
    });

    expect(resolved).toBe(VANISHED);
    // 60,000 vanished in rounds of 10,000: 6 full rounds and the empty one that ends it
    expect(plans.length).toBe(VANISHED / BATCH + 1);
    // The first round has to pass the findings that are still in a head, which are the first in the key order: where the
    // project is most of the table the planner may read the table for it. The later rounds start after the last row of
    // the previous round, and none of them reads the table from its start.
    for (const plan of plans.slice(1)) {
      // Not a Seq Scan of project_findings (one on a small table of the query, such as project_ref_heads, is fine)
      expect(seqScansOfFindings(plan)).toBe(0);
      // and the read of project_findings stays within a constant multiple of the round (it starts after the last row of
      // the previous round: the present findings and the closed ones before it are not read again)
      expect(rowsReadOfFindings(plan)).toBeLessThanOrEqual(2 * BATCH);
    }
    expect(
      await db.projectFinding.count({
        where: { projectId: project, resolvedAt: null },
      })
    ).toBe(PRESENT);
  }, 120_000);
});

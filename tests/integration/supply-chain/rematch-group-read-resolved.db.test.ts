// @vitest-environment node
/**
 * The lateral read of a group of small projects (`openFindingsOfProjects`) stays bounded when a project of the group has
 * many resolved findings (a finding is never deleted, only resolved). It does not go over the open findings only: with a
 * small batch the planner reads the batch's advisories of that project through the unique index range, resolved rows
 * included (16,492 rows read for a batch of 10 here, the same with or without the bound below), so a batch of 10 does not
 * tell the two statements apart; a batch of 50 does (about 3,000 rows read against 82,522 with the bound). The bound
 * was an advisory range from the smallest to the largest id of the batch, taken in SQL: with it the planner chose the
 * unique index range for such a project and read all the resolved rows of the batch's advisories (in a batch whose ids
 * are not contiguous, of the whole range). All numbers here are rows read in this file's table (800 projects of 1,000
 * findings with 100 open, and one of 300,000 resolved and 20 open, over 200 advisories), read for a group of 30 of the
 * small projects and the heavy one.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-group-read-resolved.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { openFindingsOfProjects } from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const PROJECTS = 800;
const ADVISORIES = 200;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
type Explained = Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
const rowsRead = (node: PlanNode): number =>
  (node['Relation Name'] === 'project_findings'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
      (node['Actual Loops'] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, c) => n + rowsRead(c), 0);

describe.skipIf(!url)(
  're-match R2: a group read stays bounded when a project of the group has many resolved findings',
  () => {
    let db: PrismaClient;
    let teamId: string;
    const stamp = Date.now();
    const prefix = `grr-${stamp}-adv-`;
    const adv = (i: number) => `${prefix}${String(i).padStart(3, '0')}`;
    const projectIds: string[] = [];
    let heavy: string;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `grr-${stamp}`, slug: `grr-${stamp}` },
        })
      ).id;
      for (let i = 0; i < ADVISORIES; i++)
        await db.osvAdvisory.create({
          data: {
            id: adv(i),
            modified: new Date(),
            isMalicious: false,
            aliases: [],
            raw: {},
          },
        });
      const ids: string[] = [];
      for (let i = 0; i < PROJECTS + 1; i++) {
        const id = `grr-${stamp}-${String(i).padStart(4, '0')}`;
        ids.push(id);
        await db.supplyChainProject.create({
          data: { id, teamId, name: id, slug: id },
        });
      }
      projectIds.push(...ids.slice(0, PROJECTS));
      heavy = ids[PROJECTS]!;
      // 800 projects of 1,000 findings over the 200 advisories, 10% open
      await db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
         SELECT gen_random_uuid()::text, p.id, $2::text || lpad((n % ${ADVISORIES})::text, 3, '0'), 'npm', 'pkg-' || n, '2.0.' || n,
                CASE WHEN n % 10 = 0 THEN NULL ELSE now() END
         FROM unnest($1::text[]) AS p(id), generate_series(0, 999) n`,
        projectIds,
        prefix
      );
      // The heavy project: 300,000 resolved findings of the advisories, and 20 open ones of the first ten
      await db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
         SELECT gen_random_uuid()::text, $1, $2::text || lpad((n % ${ADVISORIES})::text, 3, '0'), 'npm', 'res-' || n, '1.0.' || n, now()
         FROM generate_series(0, 299999) n`,
        heavy,
        prefix
      );
      await db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version)
         SELECT gen_random_uuid()::text, $1, $2::text || lpad((n % 10)::text, 3, '0'), 'npm', 'open-' || n, '1.0.' || n
         FROM generate_series(0, 19) n`,
        heavy,
        prefix
      );
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 180_000);

    afterAll(async () => {
      // an undefined team would make the deletes below delete without a condition
      if (!db || !teamId) return;
      await db.projectFinding.deleteMany({ where: { project: { teamId } } });
      await db.osvAdvisory.deleteMany({
        where: { id: { startsWith: prefix } },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      // Leave the table as it was found (no dead rows, a fresh ANALYZE): the plan tests of the files that run after this
      // one must not see a bloated table. This locks and rewrites the table, so it assumes a throwaway database (the one
      // these tests are set up with)
      await db.$executeRawUnsafe('VACUUM (FULL, ANALYZE) project_findings');
      await db.$disconnect();
    }, 120_000);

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
              `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
              ...values
            );
          };
        },
      }) as unknown as PrismaClient;

    it.each([10, 50])(
      'a group with a project of 300,000 resolved findings reads at most 30,000 rows, for a batch of %i advisories',
      async n => {
        const batch = Array.from({ length: n }, (_, i) => adv(i)).sort();
        const group = [heavy, ...projectIds.slice(200, 230)].sort();
        const rows = (await openFindingsOfProjects(
          explaining(),
          group,
          batch
        )) as unknown as Explained;
        // The open findings of the group are at most 100 for each of 30 projects and 20 for the heavy one; the heavy
        // project has 300,000 resolved ones. The bound is above what a batch of 10 reads (resolved rows of the batch's
        // advisories included) and below what the advisory bound made a batch of 50 read
        expect(rowsRead(rows[0]!['QUERY PLAN'][0]!.Plan)).toBeLessThanOrEqual(
          30_000
        );
      }
    );
  }
);

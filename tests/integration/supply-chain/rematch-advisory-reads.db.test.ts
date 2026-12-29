// @vitest-environment node
/**
 * The two reads of the re-match R2 that are not page reads of a project:
 *
 *   - `openFindingAdvisories` (the advisories of a large project, one probe of the unique index per advisory of the
 *     batch). The earlier statement read every matching open row to return a batch of ids at most.
 *   - `openFindingsOfProjects` (the lateral read of a group of small projects) keeps its statement: a bound of the advisory
 *     by the smallest and the largest of the batch fixed a project whose other open findings sort before the batch, but
 *     made a project with many resolved rows read all of them. The group read with many resolved rows is asserted in
 *     rematch-group-read-resolved.db.test.ts (a bound on the rows read, not "open rows only").
 *
 * Results are the same as those of the earlier statements (compared here with their text), with default planner settings
 * after ANALYZE on a table of a few hundred thousand rows.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-advisory-reads.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  openFindingAdvisories,
  openFindingsOfProjects,
} from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
type Explained = Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
/** The rows the scans of project_findings went over (returned and filtered out), the loops of a scan counted. */
const rowsRead = (node: PlanNode): number =>
  (node['Relation Name'] === 'project_findings'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
      (node['Actual Loops'] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, c) => n + rowsRead(c), 0);
const nodeTypes = (node: PlanNode): string[] => [
  node['Node Type'],
  ...(node.Plans ?? []).flatMap(nodeTypes),
];

describe.skipIf(!url)(
  're-match R2: the reads of the advisories of a project and of a group of projects',
  () => {
    let db: PrismaClient;
    let teamId: string;
    const stamp = Date.now();
    const adv = (label: string) => `gadv-${stamp}-${label}`;
    // Ids that the collation of the database orders differently from byte order (case, punctuation, digits)
    const mixed = [
      'a1',
      'A1',
      'a-2',
      'a_2',
      'a10',
      'a2',
      'B1',
      'b1',
      'a 3',
    ].map(adv);
    const batch = {
      open: adv('zz-open'),
      openToo: adv('zz-open-too'),
      onlyResolved: adv('zz-resolved'),
    };
    const outsideIds = Array.from(
      { length: 10 },
      (_, i) => `aa-${stamp}-out-${i}`
    );
    // Advisories of a batch that no project has findings of: they sit between the smallest and the largest id
    const fillers = Array.from(
      { length: 197 },
      (_, i) => `zz-${stamp}-fill-${String(i).padStart(3, '0')}`
    );
    const realBatch = [
      `zz-${stamp}-real-0`,
      `zz-${stamp}-real-1`,
      `zz-${stamp}-real-2`,
    ];
    const bigBatch = [...fillers, ...realBatch];
    // Ids that no row has (and no advisory): their probes find nothing, whatever the statistics of the table say
    const unseen = Array.from(
      { length: 197 },
      (_, i) => `zy-${stamp}-unseen-${String(i).padStart(3, '0')}`
    );
    const probeBatch = [...unseen, ...realBatch];
    const background = `bg-${stamp}`;
    let mixedProject: string;
    let wide: string; // many open findings outside the batch, which sort before it
    let smalls: string[];

    const insert = (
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

    /** The statements as they were before, to compare the results with. */
    const oldAdvisories = (
      projectId: string,
      ids: string[],
      from: string
    ): Promise<Array<{ advisoryId: string }>> =>
      db.$queryRawUnsafe(
        `SELECT DISTINCT "advisoryId" FROM "project_findings"
         WHERE "projectId" = $1 AND "advisoryId" = ANY($2::text[]) AND "resolvedAt" IS NULL AND "advisoryId" >= $3
         ORDER BY "advisoryId"`,
        projectId,
        ids,
        from
      );
    const oldLateral = (projectIds: string[], ids: string[]) =>
      db.$queryRawUnsafe<
        Array<{ id: string; projectId: string; advisoryId: string }>
      >(
        `SELECT f.id, f."projectId", f."advisoryId", f.ecosystem, f.name, f.version
         FROM unnest($1::text[]) AS p(id)
         CROSS JOIN LATERAL (
           SELECT id, "projectId", "advisoryId", ecosystem, name, version FROM project_findings
           WHERE "projectId" = p.id AND "advisoryId" = ANY($2::text[]) AND "resolvedAt" IS NULL
           ORDER BY "advisoryId", ecosystem, name, version LIMIT 1001
         ) f
         LIMIT 1001`,
        projectIds,
        ids
      );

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
    const planOf = (rows: unknown): PlanNode =>
      (rows as Explained)[0]!['QUERY PLAN'][0]!.Plan;

    const project = async (label: string) =>
      (
        await db.supplyChainProject.create({
          data: {
            teamId,
            name: `g-${stamp}-${label}`,
            slug: `g-${stamp}-${label}`,
          },
        })
      ).id;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `gadv-${stamp}`, slug: `gadv-${stamp}` },
        })
      ).id;
      const allAdvisories = [
        ...mixed,
        ...Object.values(batch),
        ...outsideIds,
        ...bigBatch,
        background,
      ];
      for (const id of allAdvisories)
        await db.osvAdvisory.create({
          data: {
            id,
            modified: new Date(),
            isMalicious: false,
            aliases: [],
            raw: {},
          },
        });
      // A project with open findings of some advisories, resolved ones of others, ties (many rows per advisory)
      mixedProject = await project('mixed');
      await insert(mixedProject, mixed.slice(0, 5), 25, false, 'mx-open-');
      await insert(mixedProject, mixed.slice(5), 12, true, 'mx-res-');
      await insert(mixedProject, [mixed[6]!], 3, false, 'mx-tie-');
      await insert(mixedProject, [batch.open, batch.openToo], 6, false, 'b-');
      await insert(mixedProject, [batch.onlyResolved], 9, true, 'b-res-');
      // The wide project: 150,000 open findings of advisories that sort before the batch's, and 3 advisories of the batch
      wide = await project('wide');
      await insert(wide, outsideIds, 150_000, false, 'wide-out-');
      await insert(wide, realBatch, 3_000, false, 'wide-in-');
      // Small projects (a group), with open findings of the batch's real advisories
      smalls = [];
      for (let i = 0; i < 20; i++) {
        const id = await project(`small-${String(i).padStart(2, '0')}`);
        smalls.push(id);
        await insert(id, realBatch, 20, false, 'small-');
      }
      smalls.sort();
      // The rest of the table, so that a table of a few tens of thousands of rows (cheaper to read whole) is not the case
      for (let i = 0; i < 10; i++) {
        const id = await project(`bg-${i}`);
        await insert(id, [background, ...bigBatch], 20_000, false, 'bg-');
      }
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 240_000);

    afterAll(async () => {
      // an undefined team would make the deletes below delete without a condition
      if (!db || !teamId) return;
      await db.projectFinding.deleteMany({
        where: { project: { teamId } },
      });
      await db.osvAdvisory.deleteMany({
        where: {
          id: {
            in: [
              ...mixed,
              ...Object.values(batch),
              ...outsideIds,
              ...bigBatch,
              background,
            ],
          },
        },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      // The table held 450,000 rows of this file: leave it as it was found (no dead rows and a fresh ANALYZE), so that the
      // plan tests of the files that run after this one (rematch-open-findings-layout) do not see a bloated table. This
      // locks the table and rewrites it, so it assumes a throwaway database (the one these tests are set up with)
      await db.$executeRawUnsafe('VACUUM (FULL, ANALYZE) project_findings');
      await db.$disconnect();
    }, 120_000);

    it('A: the advisories with an open finding are the same as before, in the same order, from every position', async () => {
      const ids = [
        ...mixed,
        ...Object.values(batch),
        adv('nobody'),
        mixed[0]!, // a repeated id is one advisory
      ];
      const froms = ['', ...ids.slice(0, 8), adv('zzzz'), 'a', 'B'];
      let nonEmpty = 0;
      for (const from of froms) {
        const now = await openFindingAdvisories(db, mixedProject, ids, from);
        const before = await oldAdvisories(mixedProject, ids, from);
        expect(now).toEqual(before);
        if (now.length > 0) nonEmpty++;
      }
      expect(nonEmpty).toBeGreaterThan(3);
      // only the advisories that have an open finding: not the ones with resolved rows only, nor the unknown one
      const all = (await openFindingAdvisories(db, mixedProject, ids, '')).map(
        r => r.advisoryId
      );
      expect(all).not.toContain(batch.onlyResolved);
      expect(all).not.toContain(adv('nobody'));
      expect(all).toContain(batch.open);
      expect(new Set(all).size).toBe(all.length);
    });

    it('A: reads about one row per advisory of the batch, with no scan of the project over (projectId, resolvedAt)', async () => {
      for (const from of ['', realBatch[1]!]) {
        const plan = planOf(
          await openFindingAdvisories(explaining(), wide, probeBatch, from)
        );
        expect(nodeTypes(plan).join(' > ')).not.toMatch(/Bitmap Heap Scan/);
        // the project has 153,000 open findings; one probe per advisory of the batch reads one row of it at most (the advisories of the batch that
        // other projects have many rows of may be probed through advisoryId_idx, which the statistics decide: not asserted)
        expect(rowsRead(plan)).toBeLessThanOrEqual(2 * probeBatch.length);
      }
    });

    it('B: the group read returns the same rows as before', async () => {
      // a group of small projects, a whole read (under a page): the same rows
      const group = [...smalls, mixedProject].sort();
      for (const ids of [bigBatch, realBatch, [realBatch[2]!, batch.open]]) {
        const now = await openFindingsOfProjects(db, group, ids);
        const before = await oldLateral(group, ids);
        expect(before.length).toBeLessThanOrEqual(1000);
        expect(now.map(r => r.id).sort()).toEqual(before.map(r => r.id).sort());
        // a project's rows come in the order of the subquery (advisory first)
        for (const p of group) {
          const a = now.filter(r => r.projectId === p).map(r => r.advisoryId);
          expect(a).toEqual([...a].sort());
        }
      }
      // a project with more than a page: the first page of its rows, in the same order
      for (const ids of [bigBatch, realBatch]) {
        const now = await openFindingsOfProjects(db, [wide], ids);
        const before = await oldLateral([wide], ids);
        expect(now).toHaveLength(1001);
        expect(now.map(r => r.id)).toEqual(before.map(r => r.id));
      }
    });
  }
);

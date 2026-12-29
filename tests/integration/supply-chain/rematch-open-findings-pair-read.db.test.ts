// @vitest-environment node
/**
 * SEC-18: a project with many open findings of the batch's advisories is read one advisory at a time (the project and
 * the advisory are both equalities, so the unique index gives the order). With the default planner, after ANALYZE, a
 * page of such a read has no Sort and no Incremental Sort and reads about a page of rows, at the first page and in the
 * middle. The order is the same as the read with the advisories as a list, and every row is read once.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-findings-pair-read.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  openFindingAdvisories,
  openFindingsPage,
  openFindingsPageOfAdvisory,
  rematchRun,
  type OpenFindingRow,
} from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ADVISORIES = 3;
const BIG_OPEN = 120_000;
const BIG_RESOLVED = 30_000;
const SMALL_OPEN = 3_600;
const NOW = new Date('2094-01-02T03:04:05Z');

interface PlanNode {
  'Node Type': string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
type Explained = Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;

const nodeTypes = (node: PlanNode): string[] => [
  node['Node Type'],
  ...(node.Plans ?? []).flatMap(nodeTypes),
];
const rowsRead = (node: PlanNode): number =>
  (/Scan$/.test(node['Node Type']) && node['Node Type'] !== 'Bitmap Index Scan'
    ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) *
      node['Actual Loops']
    : 0) + (node.Plans ?? []).reduce((n, c) => n + rowsRead(c), 0);

describe.skipIf(!url)(
  're-match R2: a large project is read one advisory at a time',
  () => {
    let db: PrismaClient;
    let teamId: string;
    let big: string;
    let small: string;
    const stamp = Date.now();
    const advisoryIds = Array.from(
      { length: ADVISORIES },
      (_, i) => `GHSA-pair-${stamp}-${i}`
    );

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

    const planOf = async (after: {
      ecosystem: string;
      name: string;
      version: string;
    }) => {
      const rows = (await openFindingsPageOfAdvisory(
        explaining(),
        big,
        advisoryIds[1]!,
        after
      )) as unknown as Explained;
      return rows[0]!['QUERY PLAN'][0]!.Plan;
    };

    const insert = (
      project: string,
      count: number,
      resolved: boolean,
      label: string
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
       SELECT gen_random_uuid()::text, $1, ($2::text[])[1 + (g % ${ADVISORIES})], 'npm', $5::text || lpad(g::text, 7, '0'), CASE WHEN $3::boolean THEN '2.0.0' ELSE '1.0.0' END,
              CASE WHEN $3::boolean THEN now() END
       FROM generate_series(0, $4::int - 1) g`,
        project,
        advisoryIds,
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
          data: { name: `pair-${stamp}`, slug: `pair-${stamp}` },
        })
      ).id;
      big = (
        await db.supplyChainProject.create({
          data: { teamId, name: `big-${stamp}`, slug: `big-${stamp}` },
        })
      ).id;
      small = (
        await db.supplyChainProject.create({
          data: { teamId, name: `small-${stamp}`, slug: `small-${stamp}` },
        })
      ).id;
      for (const id of advisoryIds)
        await db.osvAdvisory.create({
          data: {
            id,
            modified: NOW,
            syncedAt: NOW,
            isMalicious: false,
            aliases: [],
            raw: {},
            ranges: {
              create: [
                {
                  ecosystem: 'npm',
                  name: 'pair-pkg-0000000',
                  rangeType: 'SEMVER',
                  introduced: '0',
                  fixed: '9.0.0',
                },
              ],
            },
          },
        });
      await insert(big, BIG_OPEN, false, 'pair-pkg-');
      // the resolved ones have the same names with another version: they are among the open ones in the key order
      await insert(big, BIG_RESOLVED, true, 'pair-pkg-');
      await insert(small, SMALL_OPEN, false, 'pair-pkg-');
      await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');
    }, 180_000);

    afterAll(async () => {
      if (!db) return;
      await db.projectFinding.deleteMany({
        where: { advisoryId: { in: advisoryIds } },
      });
      await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.osvSyncRun.deleteMany({ where: { ecosystem: `pair-${stamp}` } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('a page of the large project has no Sort and no Incremental Sort and reads about a page, at the first page and in the middle', async () => {
      const first = await planOf({ ecosystem: '', name: '', version: '' });
      const middle = await planOf({
        ecosystem: 'npm',
        name: 'pair-pkg-0060001',
        version: '',
      });
      for (const plan of [first, middle]) {
        const types = nodeTypes(plan);
        expect(types).not.toContain('Sort');
        expect(types).not.toContain('Incremental Sort');
        expect(plan['Actual Rows']).toBe(1000);
        // the page, plus the resolved rows of the same range that the filter skips
        expect(rowsRead(plan)).toBeLessThanOrEqual(2000);
      }
    });

    /** All the open findings of the project in the order of `openFindingsPage`, by that read. */
    const readByList = async (project: string): Promise<OpenFindingRow[]> => {
      const all: OpenFindingRow[] = [];
      let after = { advisoryId: '', ecosystem: '', name: '', version: '' };
      for (;;) {
        const page = await openFindingsPage(db, project, advisoryIds, after);
        all.push(...page);
        if (page.length < 1000) return all;
        after = page[page.length - 1]!;
      }
    };
    const readByAdvisory = async (
      project: string
    ): Promise<OpenFindingRow[]> => {
      const all: OpenFindingRow[] = [];
      for (const { advisoryId } of await openFindingAdvisories(
        db,
        project,
        advisoryIds
      )) {
        let after = { ecosystem: '', name: '', version: '' };
        for (;;) {
          const page = await openFindingsPageOfAdvisory(
            db,
            project,
            advisoryId,
            after
          );
          all.push(...page);
          if (page.length < 1000) break;
          after = page[page.length - 1]!;
        }
      }
      return all;
    };

    it('reads the same rows in the same order as the read with the list, each once', async () => {
      const byList = await readByList(small);
      const byAdvisory = await readByAdvisory(small);
      expect(byList).toHaveLength(SMALL_OPEN);
      expect(byAdvisory.map(f => f.id)).toEqual(byList.map(f => f.id));
      expect(new Set(byAdvisory.map(f => f.id)).size).toBe(SMALL_OPEN);
    });

    it('the re-match reads a project with more than pairReadAbove open findings by advisory, and a smaller one with the list', async () => {
      const run = await db.osvSyncRun.create({
        data: {
          ecosystem: `pair-${stamp}`,
          status: 'succeeded',
          startedAt: NOW,
          finishedAt: new Date(NOW.getTime() + 1000),
        },
      });
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting({ add: (async () => undefined) as never });
      const seen = { pairs: 0, lists: 0 };
      let result: Awaited<ReturnType<typeof rematchRun>>;
      const counting = new Proxy(db, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== '$queryRaw')
            return typeof v === 'function' ? v.bind(target) : v;
          return (strings: TemplateStringsArray, ...values: unknown[]) => {
            const text = strings.join(' ');
            if (text.includes('SELECT DISTINCT "advisoryId"')) seen.pairs++;
            else if (
              text.includes('SELECT id, "projectId"') &&
              text.includes('ANY(')
            )
              seen.lists++;
            return (v as (...a: unknown[]) => unknown).call(
              target,
              strings,
              ...values
            );
          };
        },
      });
      try {
        // `small` has 3,600 open findings of the advisories: above 1,000 it is read by advisory (and `big` too)
        result = await rematchRun(counting, run.id, {
          now: () => NOW,
          pairReadAbove: 1_000,
        });
      } finally {
        setNotifyQueueForTesting(null);
      }
      // the findings are of an advisory that names pair-pkg-0000000 only: the rest is stale and was closed
      expect(seen.pairs).toBeGreaterThanOrEqual(2);
      expect(seen.lists).toBe(0);
      // every open finding is closed once: the stale ones by R2, and the one that still matches (pair-pkg-0000000) by R1,
      // as the projects have no head (`resolved` counts both)
      expect(result!.resolved).toBe(BIG_OPEN + SMALL_OPEN);
      expect(
        await db.projectFinding.count({
          where: {
            projectId: { in: [big, small] },
            advisoryId: { in: advisoryIds },
            resolvedAt: null,
          },
        })
      ).toBe(0);
    }, 300_000);
  }
);

// @vitest-environment node
/**
 * CRO-1: the list read of R2 (`openFindingsPage`) is used only for a project with at most `pairReadAbove` open findings
 * in all, of any advisory (`openFindingsWithin`). With default planner settings the planner may read a project's open
 * findings through (projectId, resolvedAt) and sort them for every page, so a page costs the project's total open
 * findings, not those of the batch: a project with a million open findings of other advisories took 165 ms a page.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-open-findings-gate.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { openFindingsWithin, rematchRun } from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const BASE = new Date('2098-05-06T07:00:00Z').getTime();
const ECO = 'rematch-gate-test';
const DAY = 86_400_000;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
const rowsRead = (node: PlanNode): number =>
  (node['Relation Name'] === 'project_findings'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
      (node['Actual Loops'] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, c) => n + rowsRead(c), 0);
const nodeTypes = (node: PlanNode): string[] => [
  node['Node Type'],
  ...(node.Plans ?? []).flatMap(nodeTypes),
];

type Kind = 'list' | 'pair' | 'other';
const kindOf = (text: string): Kind =>
  text.includes('SELECT id, "projectId"') && !text.includes('unnest(')
    ? text.includes('ORDER BY ecosystem, name, version')
      ? 'pair'
      : 'list'
    : 'other';

describe.skipIf(!url)(
  're-match R2: the list read is gated on the total open findings of the project',
  () => {
    let db: PrismaClient;
    let teamId: string;
    const stamp = Date.now();
    const pkg = `gate-pkg-${stamp}`;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 4 });
      teamId = (
        await db.team.create({
          data: { name: `gate-${stamp}`, slug: `gate-${stamp}` },
        })
      ).id;
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting({ add: (async () => undefined) as never });
    });
    afterAll(async () => {
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting(null);
      if (!db) return;
      await db.projectFinding.deleteMany({
        where: { advisoryId: { startsWith: `GHSA-gate-${stamp}` } },
      });
      await db.osvAdvisory.deleteMany({
        where: { id: { startsWith: `GHSA-gate-${stamp}` } },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    const project = async (label: string) =>
      (
        await db.supplyChainProject.create({
          data: {
            teamId,
            name: `gate-${stamp}-${label}`,
            slug: `gate-${stamp}-${label}`,
          },
        })
      ).id;
    const advisory = async (label: string, at: Date) => {
      const id = `GHSA-gate-${stamp}-${label}`;
      await db.osvAdvisory.create({
        data: {
          id,
          modified: at,
          syncedAt: at,
          isMalicious: false,
          aliases: [],
          raw: {},
          // no version 9.x is affected: every finding of it is stale
          ranges: {
            create: [
              {
                ecosystem: 'npm',
                name: pkg,
                rangeType: 'SEMVER',
                introduced: '0',
                fixed: '9.0.0',
              },
            ],
          },
        },
      });
      return id;
    };
    const addFindings = (
      projectId: string,
      advisoryId: string,
      count: number,
      tag: string,
      resolved = false,
      major = '9' // 9.x is fixed (stale); 1.x is still affected (the finding holds)
    ) =>
      db.$executeRawUnsafe(
        `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "resolvedAt")
         SELECT gen_random_uuid()::text, $1, $2, 'npm', $4::text, $7::text || '.' || $3::text || '.' || g,
                CASE WHEN $6::boolean THEN now() END
         FROM generate_series(0, $5::int - 1) g`,
        projectId,
        advisoryId,
        tag,
        pkg,
        count,
        resolved,
        major
      );
    const startRun = (at: Date) =>
      db.osvSyncRun.create({
        data: {
          ecosystem: ECO,
          status: 'succeeded',
          startedAt: at,
          finishedAt: new Date(at.getTime() + 1000),
        },
      });

    it('counts the open findings of any advisory, not the resolved ones, up to the limit', async () => {
      const at = new Date(BASE);
      const a = await advisory('count-a', at);
      const b = await advisory('count-b', at);
      const p = await project('count');
      const empty = await project('count-empty');
      await addFindings(p, a, 20, 'a');
      await addFindings(p, b, 10, 'b');
      await addFindings(p, a, 15, 'r', true);
      expect(await openFindingsWithin(db, p, 30)).toBe(true);
      expect(await openFindingsWithin(db, p, 31)).toBe(true);
      expect(await openFindingsWithin(db, p, 29)).toBe(false);
      expect(await openFindingsWithin(db, p, 1)).toBe(false);
      expect(await openFindingsWithin(db, empty, 0)).toBe(true);
      expect(await openFindingsWithin(db, p, 0)).toBe(false);
    });

    it('goes over at most limit + 1 index entries, with no Sort of any kind, for a project with far more', async () => {
      const at = new Date(BASE + DAY);
      const a = await advisory('plan-a', at);
      const p = await project('plan');
      await addFindings(p, a, 30_000, 'many');
      await db.$executeRawUnsafe('ANALYZE project_findings');
      let plan: PlanNode | undefined;
      const explaining = new Proxy(db, {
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
            const rows = (await target.$queryRawUnsafe(
              `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
              ...values
            )) as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
            plan = rows[0]!['QUERY PLAN'][0]!.Plan;
            return [{ n: 0 }];
          };
        },
      }) as unknown as PrismaClient;
      await openFindingsWithin(explaining, p, 1000);
      expect(plan).toBeDefined();
      expect(nodeTypes(plan!).join(' > ')).not.toMatch(/Sort/);
      // about the limit, not the 30,000 open findings of the project
      expect(rowsRead(plan!)).toBeLessThanOrEqual(2000);
    });

    it('reads a project with many open findings of other advisories one advisory at a time, and one with few with the list', async () => {
      const at = new Date(BASE + 2 * DAY);
      // the previous run, and an advisory older than it: not in the batch, its findings stay open
      await startRun(new Date(at.getTime() - DAY));
      const outside = await advisory(
        'outside',
        new Date(at.getTime() - 5 * DAY)
      );
      const inBatch = await advisory('batch', at);
      const big = await project('big');
      const light = await project('light');
      // more than a page of the batch's advisory when listed (so each is read alone), under pairReadAbove (3,000)
      await addFindings(big, inBatch, 1100, 'b'); // 3,600 open in all: above pairReadAbove
      await addFindings(big, outside, 2500, 'o', false, '1'); // read by no one in R2: not the batch's
      await addFindings(light, inBatch, 1100, 'b'); // 1,600 open in all
      await addFindings(light, outside, 500, 'o', false, '1');
      await startRun(at);
      const calls: Array<{ kind: Kind; values: unknown[] }> = [];
      const client = new Proxy(db, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== '$queryRaw')
            return typeof v === 'function' ? v.bind(target) : v;
          return (strings: TemplateStringsArray, ...values: unknown[]) => {
            calls.push({ kind: kindOf(strings.join(' ')), values });
            return (v as (...a: unknown[]) => unknown).call(
              target,
              strings,
              ...values
            );
          };
        },
      }) as unknown as PrismaClient;

      const run = await db.osvSyncRun.findFirstOrThrow({
        where: { ecosystem: ECO },
        orderBy: { startedAt: 'desc' },
      });
      const result = await rematchRun(client, run.id, {
        now: () => new Date(at.getTime() + 2000),
        pairReadAbove: 3000,
      });

      const of = (kind: Kind, p: string) =>
        calls.filter(c => c.kind === kind && c.values[0] === p).length;
      expect(of('list', big)).toBe(0);
      expect(of('pair', big)).toBeGreaterThan(0);
      expect(of('list', light)).toBeGreaterThan(0);
      expect(of('pair', light)).toBe(0);
      // every finding of the batch is closed once (R2 for the stale ones, R1 for those of the projects without a head)
      expect(result.resolved).toBe(2200 + 3000);
      for (const p of [big, light])
        expect(
          await db.projectFinding.count({
            where: { projectId: p, advisoryId: inBatch, resolvedAt: null },
          })
        ).toBe(0);
    }, 120_000);
  }
);

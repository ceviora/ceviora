// @vitest-environment node
/**
 * How R2 of the re-match reads a project once the data has moved since the projects were listed (ADR-0023 section 5),
 * and how the read of a group of small projects is planned.
 *
 *   SEC-22: the way a project is read is chosen from its count at the listing. A project that grew after that is read
 *     with the list of advisories for at most `pairReadAbove` rows, and then one advisory at a time, going on from the
 *     last row read (every row once).
 *   CRO-6: a group read that is rejected, or that returns more than a page (a project of the group grew), is not
 *     trusted: each project of the group is read on its own, and every stale finding is closed exactly once. A group
 *     that adds up to exactly a page is a whole read and does not fall back.
 *   SEC-23: the read of a group is one LATERAL per project, so it does not go over the open findings of the other
 *     projects of the batch's advisories. What it reads is bounded by the rows of each project of the group (once per
 *     project at most), as in `openFindingsOfProjects` in rematch.ts and ADR-0023 section 5.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-read-shape.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  openFindingsOfProjects,
  rematchRun,
} from '@/app/lib/supply-chain/rematch';

const closed = vi.hoisted(() => [] as string[]);
vi.mock('@/app/lib/supply-chain/findings', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/lib/supply-chain/findings')>();
  return {
    ...real,
    resolveFindingsById: ((
      ...args: Parameters<typeof real.resolveFindingsById>
    ) => {
      closed.push(...args[2]);
      return real.resolveFindingsById(...args);
    }) as typeof real.resolveFindingsById,
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const BASE = new Date('2097-03-04T05:00:00Z').getTime();
const ECO = 'rematch-shape-test';

type Kind = 'enumerate' | 'group' | 'advisories' | 'pair' | 'list' | 'other';
const kindOf = (text: string): Kind =>
  text.includes('GROUP BY "projectId"')
    ? 'enumerate'
    : text.includes('unnest(')
      ? 'group'
      : text.includes('SELECT DISTINCT "advisoryId"')
        ? 'advisories'
        : text.includes('SELECT id, "projectId"')
          ? text.includes('ORDER BY ecosystem, name, version')
            ? 'pair'
            : 'list'
          : 'other';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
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
/** How many times the plan scans this index again and again (a node of it that runs more than once). */
const loopedScans = (node: PlanNode, index: string): number =>
  (node['Index Name'] === index && (node['Actual Loops'] ?? 1) > 1 ? 1 : 0) +
  (node.Plans ?? []).reduce((n, c) => n + loopedScans(c, index), 0);
const indexNames = (node: PlanNode): string[] => [
  ...(node['Index Name'] ? [node['Index Name']] : []),
  ...(node.Plans ?? []).flatMap(indexNames),
];

describe.skipIf(!url)('re-match R2: the shape of the reads', () => {
  let db: PrismaClient;
  let teamId: string;
  const stamp = Date.now();
  let step = 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 6 });
    teamId = (
      await db.team.create({
        data: { name: `rs-${stamp}`, slug: `rs-${stamp}` },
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
      where: { advisoryId: { startsWith: `GHSA-rs-${stamp}` } },
    });
    await db.osvAdvisory.deleteMany({
      where: { id: { startsWith: `GHSA-rs-${stamp}` } },
    });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  const pkg = `rs-pkg-${stamp}`;

  /** An advisory that no version `9.x` is affected by, so every finding of it is stale. Its time is its own. */
  const advisory = async (label: string, at: Date, ranges = true) => {
    const id = `GHSA-rs-${stamp}-${label}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: at,
        syncedAt: at,
        isMalicious: false,
        aliases: [],
        raw: {},
        ...(ranges
          ? {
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
            }
          : {}),
      },
    });
    return id;
  };
  const project = async (label: string) =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `rs-${stamp}-${label}`,
          slug: `rs-${stamp}-${label}`,
        },
      })
    ).id;
  const addFindings = (
    projectId: string,
    advisoryId: string,
    count: number,
    tag: string,
    major = '9' // 9.x is fixed (stale); 1.x is still affected (the finding holds)
  ) =>
    db.$executeRawUnsafe(
      `INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version)
       SELECT gen_random_uuid()::text, $1, $2, 'npm', $4::text, $6::text || '.' || $3::text || '.' || g
       FROM generate_series(0, $5::int - 1) g`,
      projectId,
      advisoryId,
      tag,
      pkg,
      count,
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

  /** The client, with every raw query noted by kind, and optionally rejected or followed by a change of the data. */
  const spying = (
    hooks: {
      reject?: Kind;
      after?: (kind: Kind) => Promise<void>;
      onRows?: (kind: Kind, rows: unknown[]) => void;
    } = {}
  ) => {
    const calls: Array<{ kind: Kind; values: unknown[] }> = [];
    const client = new Proxy(db, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (prop !== '$queryRaw')
          return typeof v === 'function' ? v.bind(target) : v;
        return (strings: TemplateStringsArray, ...values: unknown[]) => {
          const kind = kindOf(strings.join(' '));
          calls.push({ kind, values });
          if (hooks.reject === kind)
            return Promise.reject(
              Object.assign(new Error('rejected for the test'), {
                code: 'XX000',
              })
            );
          const result = (v as (...a: unknown[]) => unknown).call(
            target,
            strings,
            ...values
          );
          if (!hooks.after && !hooks.onRows) return result;
          return Promise.resolve(result).then(async rows => {
            hooks.onRows?.(kind, rows as unknown[]);
            await hooks.after?.(kind);
            return rows;
          });
        };
      },
    }) as unknown as PrismaClient;
    return { client, calls };
  };

  /** Every id was closed once (the ids closed by R2, which is where the reads of this file lead). */
  const expectClosedOnce = (expected: number) => {
    expect(closed).toHaveLength(expected);
    expect(new Set(closed).size).toBe(expected);
  };

  it('SEC-22: a project that grew after the listing is read with the list for pairReadAbove rows, then by advisory from the last row read, each row once', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const a = await advisory('g-a', at);
    const b = await advisory('g-b', at);
    const p = await project('grow');
    await addFindings(p, a, 5, 'first'); // 5 when the project is listed
    const run = await startRun(at);
    closed.length = 0;
    let grown = false;
    type Key = {
      advisoryId: string;
      ecosystem: string;
      name: string;
      version: string;
    };
    let expected: string[] = [];
    const read: string[] = [];
    const keyOf = (r: Key) =>
      `${r.advisoryId}|${r.ecosystem}|${r.name}|${r.version}`;
    const { client, calls } = spying({
      after: async kind => {
        if (kind !== 'enumerate' || grown) return;
        grown = true;
        // 6,000 after the listing, over two advisories: 1,000 of them still hold (1.x) and are mixed in with the stale
        // ones (9.x, which sort after them), and the list read stops inside a (2,000 of its 3,500 rows)
        await addFindings(p, a, 2495, 'later');
        await addFindings(p, a, 1000, '0', '1');
        await addFindings(p, b, 2500, 'later');
        expected = (
          await db.$queryRawUnsafe<Key[]>(
            `SELECT "advisoryId", ecosystem, name, version FROM project_findings
             WHERE "projectId" = $1 AND "resolvedAt" IS NULL
             ORDER BY "advisoryId", ecosystem, name, version`,
            p
          )
        ).map(keyOf);
      },
      onRows: (kind, rows) => {
        if (kind === 'list' || kind === 'pair')
          read.push(...(rows as Key[]).map(keyOf));
      },
    });

    const result = await rematchRun(client, run.id, {
      now: () => new Date(at.getTime() + 2000),
      pairReadAbove: 2000,
    });

    const count = (kind: Kind) => calls.filter(c => c.kind === kind).length;
    expect(count('enumerate')).toBe(1);
    // 2,000 rows by the list (two pages of 1,000), the rest one advisory at a time
    expect(count('list')).toBeLessThanOrEqual(2);
    expect(count('advisories')).toBe(1);
    expect(count('pair')).toBeGreaterThanOrEqual(3);
    // the list rows and then the advisory rows are exactly the database's order, each key once: the advisory where
    // the list stopped is read on from its last row (not from its start), the next one from its start
    expect(expected).toHaveLength(6000);
    expect(new Set(read).size).toBe(read.length);
    expect(read).toEqual(expected);
    // 5,000 stale ones are closed by R2, once each; the 1,000 that hold are closed by R1 (no head): 6,000 in all
    expect(result.resolved).toBe(6000);
    expectClosedOnce(5000);
    expect(
      await db.projectFinding.count({
        where: { projectId: p, resolvedAt: null },
      })
    ).toBe(0);
  }, 120_000);

  /** Three projects of 3 findings each, listed together as one group. */
  const smallGroup = async (label: string, at: Date) => {
    const a = await advisory(label, at);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = await project(`${label}-${i}`);
      await addFindings(p, a, 3, 'small');
      ids.push(p);
    }
    ids.sort();
    return { a, ids };
  };

  it('CRO-6: a group read that is rejected falls back to one read per project, and every stale finding is closed once', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const { ids } = await smallGroup('rej', at);
    const run = await startRun(at);
    closed.length = 0;
    const { client, calls } = spying({ reject: 'group' });

    const result = await rematchRun(client, run.id, {
      now: () => new Date(at.getTime() + 2000),
    });

    expect(calls.filter(c => c.kind === 'group')).toHaveLength(1);
    expect(calls.filter(c => c.kind === 'list').map(c => c.values[0])).toEqual(
      ids
    );
    expect(result.resolved).toBe(9);
    expectClosedOnce(9);
  }, 120_000);

  it('CRO-6: a group whose project grew by 1,000 after the listing returns more than a page, and is read project by project', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const { a, ids } = await smallGroup('fill', at);
    const run = await startRun(at);
    closed.length = 0;
    let grown = false;
    const { client, calls } = spying({
      after: async kind => {
        if (kind !== 'enumerate' || grown) return;
        grown = true;
        await addFindings(ids[1]!, a, 1000, 'more');
      },
    });

    const result = await rematchRun(client, run.id, {
      now: () => new Date(at.getTime() + 2000),
    });

    expect(calls.filter(c => c.kind === 'group')).toHaveLength(1);
    // the grown project has 1,003 open findings: a page of 1,000 and a page of 3
    expect(calls.filter(c => c.kind === 'list').map(c => c.values[0])).toEqual([
      ids[0],
      ids[1],
      ids[1],
      ids[2],
    ]);
    expect(result.resolved).toBe(1009);
    expectClosedOnce(1009);
  }, 120_000);

  it('SEC-23: a group whose open findings add up to exactly a page is one whole read, and does not fall back', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const a = await advisory('exact', at);
    for (let i = 0; i < 4; i++) {
      const p = await project(`exact-${i}`);
      await addFindings(p, a, 250, 'exact');
    }
    const run = await startRun(at);
    closed.length = 0;
    const { client, calls } = spying();

    const result = await rematchRun(client, run.id, {
      now: () => new Date(at.getTime() + 2000),
    });

    expect(calls.filter(c => c.kind === 'group')).toHaveLength(1);
    expect(calls.filter(c => c.kind === 'list')).toHaveLength(0);
    expect(calls.filter(c => c.kind === 'pair')).toHaveLength(0);
    expect(result.resolved).toBe(1000);
    expectClosedOnce(1000);
  }, 120_000);

  it('SEC-23: the group read does not go over the open findings of other advisories of its projects', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const inBatch = await advisory('lat-in', at);
    const outside = await advisory('lat-out', at, false);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const p = await project(`lat-${i}`);
      ids.push(p);
      await addFindings(p, inBatch, 3, 'in');
      // 5,000 open findings each of an advisory that is not in the batch: 100,000 rows in all
      await addFindings(p, outside, 5000, 'out');
    }
    ids.sort();
    // and a project that is not in the group has many open findings of the advisory of the batch: a read through the
    // advisory alone would go over them for every project of the group
    await addFindings(await project('lat-big'), inBatch, 30_000, 'big');
    await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');

    const explaining = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$queryRaw') {
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return async (strings: TemplateStringsArray, ...values: unknown[]) =>
          target.$queryRawUnsafe(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${strings.reduce(
              (sql, part, i) => sql + (i === 0 ? '' : '$' + i) + part,
              ''
            )}`,
            ...values
          );
      },
    }) as unknown as PrismaClient;
    const explained = (await openFindingsOfProjects(explaining, ids, [
      inBatch,
    ])) as unknown as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
    const plan = explained[0]!['QUERY PLAN'][0]!.Plan;

    // 60 rows are returned; the read does not go over the 100,000 others, nor the 30,000 of the other project, and does not use (projectId, resolvedAt)
    expect(rowsRead(plan)).toBeLessThanOrEqual(200);
    expect(indexNames(plan)).not.toContain(
      'project_findings_projectId_resolvedAt_idx'
    );

    const rows = await openFindingsOfProjects(db, ids, [inBatch]);
    expect(rows).toHaveLength(60);
    // every project's 3 rows, and the rows of one project in the order of the unique key (the projects are not ordered)
    for (const id of ids) {
      const own = rows.filter(r => r.projectId === id).map(r => r.version);
      expect(own).toHaveLength(3);
      expect(own).toEqual([...own].sort());
    }
  }, 180_000);

  it('SEC-23: with 200 advisories in the batch the group read reads at most the rows of its projects and does not loop over the advisory index', async () => {
    const at = new Date(BASE + ++step * 3_600_000);
    const batch: string[] = [];
    for (let i = 0; i < 200; i++)
      batch.push(await advisory(`b200-${i}`, at, false));
    const outside = await advisory('b200-out', at, false);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const p = await project(`b200-${i}`);
      ids.push(p);
      // 3 findings of the batch's advisories, and 5,000 open ones of an advisory outside it
      for (let k = 0; k < 3; k++)
        await addFindings(p, batch[(i * 3 + k) % 200]!, 1, `in${k}`);
      await addFindings(p, outside, 5000, 'out');
    }
    ids.sort();
    await addFindings(await project('b200-big'), batch[0]!, 30_000, 'big');
    await db.$executeRawUnsafe('VACUUM (ANALYZE) project_findings');

    const explaining = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$queryRaw') {
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return async (strings: TemplateStringsArray, ...values: unknown[]) =>
          target.$queryRawUnsafe(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${strings.reduce(
              (sql, part, i) => sql + (i === 0 ? '' : '$' + i) + part,
              ''
            )}`,
            ...values
          );
      },
    }) as unknown as PrismaClient;
    const explained = (await openFindingsOfProjects(
      explaining,
      ids,
      batch
    )) as unknown as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
    const plan = explained[0]!['QUERY PLAN'][0]!.Plan;

    // the rows of the group's projects (the batch's and the others) are the most it reads; the other project's 30,000
    // are not read, and the advisory index is not scanned once per project with the project as a Filter
    expect(rowsRead(plan)).toBeLessThanOrEqual(20 * 5003);
    expect(loopedScans(plan, 'project_findings_advisoryId_idx')).toBe(0);

    const rows = await openFindingsOfProjects(db, ids, batch);
    expect(rows).toHaveLength(60);
  }, 180_000);
});

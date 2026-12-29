// @vitest-environment node
/**
 * How a re-match reads the heads (ADR-0023 section 5, SEC-9) against a real PostgreSQL: light projects in groups,
 * heavy projects set by set with a keyset on the primary key, a group that reaches its row limit falling back to the
 * heavy path. The findings are compared with the single-statement read of before SEC-9, run here as the oracle.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-heads.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  advisoryGroups,
  matchComponents,
  planMatch,
  withinFindingsLimit,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';
import { rematchRun } from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2097-03-05T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ECO = 'rematch-heads-test';

describe.skipIf(!url)('re-match reads the heads in bounded statements', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let pkg: string;
  const advisoryIds: string[] = [];
  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async (deletedAt: Date | null = null) => {
    const n = unique('p');
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n, deletedAt },
    });
    return project.id;
  };

  const newRun = (at: Date) =>
    db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status: 'succeeded',
        startedAt: at,
        finishedAt: new Date(at.getTime() + 1000),
      },
    });

  /** Advisories as the matcher reads them; `weight` ranges make a version cost that much work. */
  const advisoryRecord = async (
    malicious: boolean,
    ranges = 1
  ): Promise<AdvisoryRecord> => {
    const id = unique('GHSA-rh');
    advisoryIds.push(id);
    const record: AdvisoryRecord = {
      id,
      isMalicious: malicious,
      versions: [],
      ranges: Array.from({ length: ranges }, () => ({
        ecosystem: 'npm',
        name: pkg,
        rangeType: 'SEMVER',
        introduced: '0',
        fixed: '9.0.0',
      })),
    };
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: malicious,
        aliases: [],
        raw: {},
        ranges: { create: record.ranges.map(r => ({ ...r })) },
      },
    });
    return record;
  };

  /** A head of `ref` on a new set of the given versions of the package. */
  const setHead = async (
    projectId: string,
    ref: string,
    versions: string[],
    lastSeenAt: Date = ago(1)
  ) => {
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: versions.length,
        createdAt: lastSeenAt,
        components: {
          createMany: {
            data: versions.map(version => ({
              ecosystem: 'npm',
              name: pkg,
              version,
            })),
          },
        },
      },
    });
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId,
        componentSetId: set.id,
        ref,
        lockfileKind: 'pnpm-lock',
        createdAt: lastSeenAt,
      },
    });
    await db.projectRefHead.create({
      data: { projectId, ref, snapshotId: snapshot.id, lastSeenAt },
    });
    return set.id;
  };

  /** The distinct rows of the live heads in the window, the way the single statement of before SEC-9 read them. */
  const oracleRows = (projectIds: string[]) =>
    db.$queryRaw<Array<Component & { projectId: string }>>`
      SELECT DISTINCT h."projectId", c.ecosystem, c.name, c.version
      FROM set_components c
      JOIN dependency_snapshots s ON s."componentSetId" = c."componentSetId"
      JOIN project_ref_heads h ON h."snapshotId" = s.id
      JOIN supply_chain_projects pr ON pr.id = h."projectId" AND pr."deletedAt" IS NULL
      WHERE c.ecosystem = 'npm' AND c.name = ${pkg} AND h."lastSeenAt" >= ${ago(30)}
        AND h."projectId" = ANY(${projectIds}::text[])`;

  /** The findings every project must have: planMatch over all its rows, as before SEC-9. */
  const expected = async (
    projectIds: string[],
    advisories: AdvisoryRecord[],
    limit: number
  ) => {
    const rows = await oracleRows(projectIds);
    const groups = advisoryGroups(advisories);
    const out = new Map<string, string[]>();
    for (const projectId of projectIds) {
      const mine = rows.filter(r => r.projectId === projectId);
      if (mine.length === 0) continue;
      const plan = planMatch(mine, advisories, limit);
      const found = [
        ...matchComponents(plan.malicious, groups.malicious),
        ...matchComponents(plan.vulnerable, groups.vulnerable),
      ];
      const within = withinFindingsLimit(found, plan.notEvaluated);
      const list = within.limit === null ? found : within.findings;
      if (list.length > 0)
        out.set(
          projectId,
          list.map(f => `${f.advisoryId}|${f.version}`).sort()
        );
    }
    return out;
  };

  const stored = async (projectIds: string[]) => {
    const rows = await db.projectFinding.findMany({
      where: { projectId: { in: projectIds }, advisoryId: { in: advisoryIds } },
    });
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const list = out.get(r.projectId) ?? [];
      list.push(`${r.advisoryId}|${r.version}`);
      out.set(r.projectId, list);
    }
    for (const list of out.values()) list.sort();
    return out;
  };

  const variants = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `1.0.0-${prefix}.${i}`);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `rh-${stamp}`, slug: `rh-${stamp}` },
      })
    ).id;
    const { setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue');
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
  });
  afterAll(async () => {
    const { setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue');
    setNotifyQueueForTesting(null);
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  /** Light projects, a heavy one over several sets, a deleted one and an out-of-window head. */
  const scenario = async () => {
    pkg = unique('rh-pkg');
    const advisories = [
      await advisoryRecord(true, 2),
      await advisoryRecord(false, 1),
    ];
    const light = [await newProject(), await newProject(), await newProject()];
    await setHead(light[0]!, 'main', ['1.0.0', '1.0.1']);
    await setHead(light[1]!, 'main', ['1.0.0']);
    await setHead(light[2]!, 'main', ['9.1.0']); // fixed: no finding
    const heavy = await newProject();
    for (const [i, ref] of ['main', 'dev', 'next'].entries())
      await setHead(heavy, ref, [
        ...variants(`s${i}`, 9),
        ...variants('shared', 4),
      ]);
    const deleted = await newProject(new Date(NOW.getTime() - DAY));
    await setHead(deleted, 'main', variants('d', 12));
    const old = await newProject();
    await setHead(old, 'main', variants('o', 12), ago(60));
    return { advisories, light, heavy, all: [...light, heavy, deleted, old] };
  };

  const run = async (match: { limit: number; page: number }) => {
    const r = await newRun(NOW);
    const info = vi.spyOn(logger, 'info');
    await rematchRun(db, r.id, { now: () => NOW, match });
    return info;
  };

  it.each([
    ['one statement for every project (page 1000)', 1000],
    ['groups and a heavy project (page 6)', 6],
    ['one light project per group, the rest heavy (page 1)', 1],
  ])('finds what the single statement found: %s', async (_label, page) => {
    const { advisories, all, heavy } = await scenario();
    const want = await expected(all, advisories, 8);
    // The heavy project holds 3 x 9 + 4 distinct variants of cost 2 against the malicious group: past the limit of 8
    expect(want.size).toBeGreaterThanOrEqual(3);

    const info = await run({ limit: 8, page });

    expect(await stored(all)).toEqual(want);
    const heavyRead = info.mock.calls.find(c =>
      String(c[0]).includes('set by set')
    );
    if (page === 1000) expect(heavyRead).toBeUndefined();
    else {
      // Every one of the three sets of the heavy project is read, on any page size (a missed set page would show here)
      const heavyLog = (
        heavyRead![1] as {
          metadata: {
            heavy: Array<{ projectId: string; sets: number; rows: number }>;
          };
        }
      ).metadata.heavy.find(h => h.projectId === heavy);
      expect(heavyLog).toMatchObject({ sets: 3, rows: 39 });
    }
  });

  it('reads only the heavy projects set by set, and skips the deleted project and the old head', async () => {
    const { advisories, light, heavy, all } = await scenario();
    const info = await run({ limit: 8, page: 6 });
    const call = info.mock.calls.find(c =>
      String(c[0]).includes('set by set')
    )!;
    const meta = (
      call[1] as {
        metadata: {
          heavy: Array<{ projectId: string; sets: number; rows: number }>;
        };
      }
    ).metadata;
    expect(meta.heavy.map(h => h.projectId)).toEqual([heavy]);
    expect(meta.heavy[0]).toMatchObject({ sets: 3, rows: 39 });
    expect(await stored(all)).toEqual(await expected(all, advisories, 8));
    expect(await stored(light)).toHaveProperty('size', 2);
  });

  it('reads a group again project by project when it reaches the row limit after the count (a moving head)', async () => {
    const { advisories, light, all } = await scenario();
    const r = await newRun(NOW);
    const info = vi.spyOn(logger, 'info');
    let moved = false;
    // Right after the count of rows per project, a head of a light project gets many more versions
    const moving = new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop !== '$queryRaw') {
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value;
        }
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const out = await target.$queryRaw(strings, ...values);
          if (!moved && /GROUP BY hs?\."projectId"/.test(strings.join('?'))) {
            moved = true;
            await setHead(light[0]!, 'late', variants('late', 12));
          }
          return out;
        };
      },
    }) as PrismaClient;

    await rematchRun(moving, r.id, {
      now: () => NOW,
      match: { limit: 8, page: 6 },
    });

    expect(moved).toBe(true);
    const call = info.mock.calls.find(c =>
      String(c[0]).includes('set by set')
    )!;
    const projects = (
      call[1] as { metadata: { heavy: Array<{ projectId: string }> } }
    ).metadata.heavy.map(h => h.projectId);
    // The three light projects were one group (counts 2 + 1 + 1 within the page): all of them go to the heavy path
    const meta = call[1] as {
      metadata: { fallbackGroups: number; fallbackProjects: number };
    };
    expect(meta.metadata).toMatchObject({
      fallbackGroups: 1,
      fallbackProjects: 3,
    });
    expect(projects).toEqual(
      expect.arrayContaining([light[0]!, light[1]!, light[2]!])
    );
    expect(await stored(all)).toEqual(await expected(all, advisories, 8));
  });

  it('matches a heavy project of 100 000 rows over 20 sets with the default sizes, the same as the single statement', async () => {
    pkg = unique('rh-big');
    const malicious: AdvisoryRecord[] = [];
    for (let i = 0; i < 13; i++) malicious.push(await advisoryRecord(true, 1));
    const project = await newProject();
    for (let s = 0; s < 20; s++) {
      const set = await db.componentSet.create({
        data: {
          projectId: project,
          digest: createHash('sha256').update(randomUUID()).digest('hex'),
          componentCount: 5000,
          createdAt: ago(1),
        },
      });
      await db.$executeRaw`
        INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev)
        SELECT ${set.id}, 'npm', ${pkg}, '1.0.0-s' || ${s}::text || '.' || g::text, false, false
        FROM generate_series(1, 5000) AS g`;
      const snapshot = await db.dependencySnapshot.create({
        data: {
          projectId: project,
          componentSetId: set.id,
          ref: `r${s}`,
          lockfileKind: 'pnpm-lock',
          createdAt: ago(1),
        },
      });
      await db.projectRefHead.create({
        data: {
          projectId: project,
          ref: `r${s}`,
          snapshotId: snapshot.id,
          lastSeenAt: ago(1),
        },
      });
    }
    const r = await newRun(NOW);
    const info = vi.spyOn(logger, 'info');
    const started = Date.now();
    await rematchRun(db, r.id, { now: () => NOW });
    const seconds = (Date.now() - started) / 1000;

    const call = info.mock.calls.find(c =>
      String(c[0]).includes('set by set')
    )!;
    expect(
      (call[1] as { metadata: { heavy: Array<{ rows: number }> } }).metadata
        .heavy[0]
    ).toMatchObject({ rows: 100_000 });
    // 100 000 variants x 13 ranges = 1.3 million evaluations: past the limit, the malicious ones are kept
    expect(await stored([project])).toEqual(
      await expected([project], malicious, 250_000)
    );
    expect(seconds).toBeLessThan(120);
  }, 300_000);
});

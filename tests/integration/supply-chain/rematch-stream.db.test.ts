// @vitest-environment node
/**
 * A re-match batch holds one chunk of a light group, or one heavy project, at a time (ADR-0023 section 5, TPA-4):
 * matchHeads hands the findings to a sink and does not keep them. rematchRun writes R2 first, a project at a time in
 * transactions of at most a page of ids, and the new matches per chunk, one transaction per project. The outcome is the
 * same as with one group per batch.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-stream.db.test.ts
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
import type { AdvisoryRecord, Finding } from '@/app/lib/supply-chain/match';
import {
  matchWithinProjectLimits,
  rematchRun,
} from '@/app/lib/supply-chain/rematch';
import { logger } from '@/app/lib/monitoring/logger';
import { matchHeads } from '@/app/lib/supply-chain/rematch-heads';

// The lock and the stale resolve of the re-match are counted; they run for real
const writes = vi.hoisted(() => ({
  locks: [] as string[],
  resolved: [] as number[],
  /** The order of the page reads (`page`) and of the stale writes (`resolve:<project>:<n>`). */
  events: [] as string[],
}));
vi.mock('@/app/lib/supply-chain/findings', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/lib/supply-chain/findings')>();
  return {
    ...real,
    withProjectLock: ((...args: Parameters<typeof real.withProjectLock>) => {
      writes.locks.push(args[1]);
      return real.withProjectLock(...args);
    }) as typeof real.withProjectLock,
    resolveFindingsById: ((
      ...args: Parameters<typeof real.resolveFindingsById>
    ) => {
      if (args[2].length > 0) {
        writes.resolved.push(args[2].length);
        writes.events.push(`resolve:${args[1]}:${args[2].length}`);
      }
      return real.resolveFindingsById(...args);
    }) as typeof real.resolveFindingsById,
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2098-05-07T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ECO = 'rematch-stream-test';

describe.skipIf(!url)('re-match writes findings per group', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let pkg: string;
  const advisoryIds: string[] = [];
  const unique = (label: string) => `${label}-${stamp}-${++counter}`;
  const labels = new Map<string, string>();

  const newProject = async (label: string) => {
    const n = unique('p');
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
    });
    labels.set(project.id, label);
    return project.id;
  };

  const newAdvisory = async (
    malicious: boolean,
    fixed = '9.0.0'
  ): Promise<AdvisoryRecord> => {
    const id = unique('GHSA-rs');
    advisoryIds.push(id);
    const range = {
      ecosystem: 'npm',
      name: pkg,
      rangeType: 'SEMVER',
      introduced: '0',
      fixed,
    };
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: malicious,
        aliases: [],
        raw: {},
        ranges: { create: [range] },
      },
    });
    return { id, isMalicious: malicious, versions: [], ranges: [range] };
  };

  const setHead = async (
    projectId: string,
    ref: string,
    versions: string[]
  ) => {
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: versions.length,
        createdAt: ago(1),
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
        createdAt: ago(1),
      },
    });
    await db.projectRefHead.create({
      data: { projectId, ref, snapshotId: snapshot.id, lastSeenAt: ago(1) },
    });
    return set.id;
  };

  const variants = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `1.0.0-${prefix}.${i}`);

  const existing = (
    projectId: string,
    advisoryId: string,
    version: string,
    resolvedAt: Date | null
  ) =>
    db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: pkg,
        version,
        firstSeenAt: ago(5),
        openedAt: ago(5),
        notifiedAt: ago(5),
        resolvedAt,
      },
    });

  /** The client, with a hook that runs before the n-th raw query (1 is the first) of whatever uses it. */
  const driftOn = (hook: (call: number, args: unknown[]) => Promise<void>) => {
    let calls = 0;
    return new Proxy(db, {
      get(target, prop) {
        if (prop !== '$queryRaw') {
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return async (...args: unknown[]) => {
          await hook(++calls, args);
          return (target.$queryRaw as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
  };

  const cleanup = async () => {
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
    labels.clear();
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `rs-${stamp}`, slug: `rs-${stamp}` },
      })
    ).id;
    const { setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue');
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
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

  /**
   * L1..L3: light, two versions each (L1 has a resolved finding that matches again). M: light, new findings and a stale
   * open one. S: no head, a stale open finding. H: heavy at page 4, three sets of 6 versions.
   */
  const scenario = async () => {
    pkg = unique('rs-pkg');
    const malicious = await newAdvisory(true);
    const vulnerable = await newAdvisory(false);
    const ids: Record<string, string> = {};
    for (const label of ['L1', 'L2', 'L3', 'M'] as const) {
      ids[label] = await newProject(label);
      await setHead(ids[label], 'main', ['1.0.0', '1.0.1']);
    }
    await existing(ids['L1']!, malicious.id, '1.0.0', ago(2));
    await existing(ids['M']!, vulnerable.id, '9.1.0', null);
    ids['S'] = await newProject('S');
    await existing(ids['S']!, malicious.id, '9.1.0', null);
    ids['H'] = await newProject('H');
    for (const [i, ref] of ['main', 'dev', 'next'].entries())
      await setHead(ids['H']!, ref, variants(`s${i}`, 6));
    return { advisories: [malicious, vulnerable], ids };
  };

  const snapshot = async () => {
    const rows = await db.projectFinding.findMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    const adv = new Map(advisoryIds.map((id, i) => [id, `A${i}`]));
    return rows
      .map(
        r =>
          `${labels.get(r.projectId)}|${adv.get(r.advisoryId)}|${r.version}|` +
          `${r.resolvedAt !== null}|${r.isMalicious}`
      )
      .sort();
  };

  const rematch = async (page: number, client: PrismaClient = db) => {
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status: 'succeeded',
        startedAt: NOW,
        finishedAt: new Date(NOW.getTime() + 1000),
      },
    });
    return rematchRun(client, run.id, { now: () => NOW, match: { page } });
  };

  it('leaves the same findings and counts as one group per batch', async () => {
    await scenario();
    const grouped = await rematch(4);
    const groupedRows = await snapshot();
    await cleanup();
    await scenario();
    const single = await rematch(1000);
    const singleRows = await snapshot();

    expect(groupedRows).toEqual(singleRows);
    const counts = (r: typeof grouped) => ({
      advisories: r.advisories,
      opened: r.opened,
      reopened: r.reopened,
      resolved: r.resolved,
    });
    const g = counts(grouped);
    expect(g).toEqual(counts(single));
    // The scenario exercises every kind of write: new, reopened, and resolved by R2 (M and the stale-only S)
    expect(g.opened).toBeGreaterThan(0);
    expect(g.reopened).toBe(1);
    expect(g.resolved).toBe(2);
    expect(groupedRows).toContain('S|A0|9.1.0|true|false');
    expect(groupedRows).toContain('M|A1|9.1.0|true|false');
    expect(groupedRows).toContain('L1|A0|1.0.0|false|true');
  });

  const mapsOf = async (page: number) => {
    const { advisories } = await scenario();
    const delivered: Array<Map<string, Finding[]>> = [];
    const settings = { page };
    const returned = await matchHeads(db, advisories, ago(30), settings);
    const sinkReturned = await matchHeads(
      db,
      advisories,
      ago(30),
      settings,
      async found => {
        delivered.push(new Map(found));
      }
    );
    return { returned, sinkReturned, delivered };
  };

  it('hands each light group and each heavy project to the sink once, and keeps nothing', async () => {
    const { returned, sinkReturned, delivered } = await mapsOf(4);
    // 4 light projects of 2 rows in groups of 4 rows, then the heavy project; S has no head
    expect(sinkReturned.size).toBe(0);
    expect(delivered.map(m => m.size)).toEqual([2, 2, 1]);
    const union = new Map<string, Finding[]>();
    for (const m of delivered)
      for (const [projectId, findings] of m) {
        expect(union.has(projectId)).toBe(false);
        union.set(projectId, findings);
      }
    expect([...union.keys()].sort()).toEqual([...returned.keys()].sort());
    for (const [projectId, findings] of returned)
      expect(union.get(projectId)).toEqual(findings);
    expect(returned.size).toBe(5);
  });

  it('gives the same result with a sink when everything is one group', async () => {
    const { returned, delivered } = await mapsOf(1000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual(returned);
  });

  it('hands the projects of a group that outgrew its page to the sink one by one', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    const a = await newProject('a');
    const b = await newProject('b');
    const setA = await setHead(a, 'main', ['1.0.0', '1.0.1']);
    await setHead(b, 'main', ['1.0.0', '1.0.1']);
    // Between the count and the read of the group, a set gets one more row than the page holds; it is gone again for
    // the next statement (the read of the heavy path)
    const extra = { componentSetId: setA, ecosystem: 'npm', name: pkg };
    const drifting = driftOn(async call => {
      if (call === 2)
        await db.setComponent.create({ data: { ...extra, version: '1.0.9' } });
      if (call === 3)
        await db.setComponent.deleteMany({
          where: { ...extra, version: '1.0.9' },
        });
    });
    const settings = { page: 4 };
    const delivered: Array<Map<string, Finding[]>> = [];
    await matchHeads(drifting, [advisory], ago(30), settings, async found => {
      delivered.push(new Map(found));
    });
    const plain = await matchHeads(db, [advisory], ago(30), settings);
    expect(delivered.map(m => m.size)).toEqual([1, 1]);
    const union = new Map(delivered.flatMap(m => [...m]));
    expect(union).toEqual(plain);
    expect(plain.size).toBe(2);
  });

  /** An advisory that names `pairs` extra packages that no project has, so that a match reads that many pairs. */
  const withDecoys = (advisory: AdvisoryRecord, extra: number) => ({
    ...advisory,
    ranges: [
      ...advisory.ranges,
      ...Array.from({ length: extra }, (_, i) => ({
        ...advisory.ranges[0]!,
        name: `${pkg}-decoy-${i}`,
      })),
    ],
  });

  it.each([
    [4, 5],
    [1, 8],
  ])(
    'gives the same findings at %i pairs (hashed IN) and %i pairs (keys)',
    async (few, many) => {
      const { advisories } = await scenario();
      const settings = { page: 4 };
      const small = advisories.map(a => withDecoys(a, few - 1));
      const large = advisories.map(a => withDecoys(a, many - 1));
      // each advisory names pkg and its decoys: the pairs are the same set for both of them
      const a = await matchHeads(db, small, ago(30), settings);
      const b = await matchHeads(db, large, ago(30), settings);
      expect(a.size).toBe(5);
      expect(b).toEqual(a);
    }
  );

  it('keeps apart pairs that a plain concatenation would mix (the key is length-prefixed)', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    // ecosystem 'npm' + name 'xy' and ecosystem 'npmx' + name 'y' are the same text when joined
    const named = {
      ...advisory,
      ranges: [
        { ...advisory.ranges[0]!, name: 'xy' },
        ...Array.from({ length: 5 }, (_, i) => ({
          ...advisory.ranges[0]!,
          name: `${pkg}-d${i}`,
        })),
      ],
    };
    const project = await newProject('c');
    const set = await db.componentSet.create({
      data: {
        projectId: project,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: 5,
        createdAt: ago(1),
        components: {
          createMany: {
            data: [
              { ecosystem: 'npm', name: 'xy', version: '1.0.0' },
              { ecosystem: 'npm', name: 'xy', version: '1.0.1' },
              { ecosystem: 'npmx', name: 'y', version: '1.0.0' },
              { ecosystem: 'npmx', name: 'y', version: '1.0.1' },
              { ecosystem: 'npmx', name: 'y', version: '1.0.2' },
            ],
          },
        },
      },
    });
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId: project,
        componentSetId: set.id,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        createdAt: ago(1),
      },
    });
    await db.projectRefHead.create({
      data: {
        projectId: project,
        ref: 'main',
        snapshotId: snapshot.id,
        lastSeenAt: ago(1),
      },
    });
    // 6 pairs, so the key form; a page of 2 holds the two npm rows but not the three of 'npmx' on top of them
    const info = vi.spyOn(logger, 'info');
    const found = await matchHeads(db, [named], ago(30), { page: 2 });
    expect(
      info.mock.calls.some(c => String(c[0]).includes('heavy projects'))
    ).toBe(false);
    expect(
      found
        .get(project)
        ?.map(f => f.version)
        .sort()
    ).toEqual(['1.0.0', '1.0.1']);
  });

  it('does not read anything for an advisory that names no package', async () => {
    await scenario();
    const empty: AdvisoryRecord = {
      id: 'GHSA-none',
      isMalicious: false,
      versions: [],
      ranges: [],
    };
    const sink = vi.fn(async () => undefined);
    const found = await matchHeads(db, [empty], ago(30), { page: 4 }, sink);
    expect(found.size).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });

  it('sends a group to the heavy path when its rows before DISTINCT pass the page, though the distinct rows fit', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    const a = await newProject('a');
    await setHead(a, 'main', ['1.0.0', '1.0.1']);
    // Between the count and the read of the group, a second head of another set with the same two versions appears:
    // 4 rows are read, 2 of them distinct, and the page is 3
    const drifting = driftOn(async call => {
      if (call === 2) await setHead(a, 'dev', ['1.0.0', '1.0.1']);
    });
    const info = vi.spyOn(logger, 'info');
    const delivered: Array<Map<string, Finding[]>> = [];
    await matchHeads(drifting, [advisory], ago(30), { page: 3 }, async f => {
      delivered.push(new Map(f));
    });
    const fallback = info.mock.calls.find(c =>
      String(c[0]).includes('heavy projects')
    );
    expect(fallback?.[1]).toMatchObject({
      metadata: { fallbackGroups: 1, fallbackProjects: 1 },
    });
    const plain = await matchHeads(db, [advisory], ago(30), { page: 1000 });
    expect(new Map(delivered.flatMap(m => [...m]))).toEqual(plain);
    expect(plain.get(a)).toHaveLength(2);
  });

  it('hands a light group to the sink in chunks whose work fits one match, with the same findings', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await newProject(`c${i}`);
      ids.push(id);
      await setHead(id, 'main', ['1.0.0', '1.0.1']);
    }
    // 6 projects x 2 versions: work 12 against a limit of 5 gives chunks of 2 projects (4 findings each)
    const settings = { page: 1000, limit: 5 };
    const delivered: Array<Map<string, Finding[]>> = [];
    await matchHeads(db, [advisory], ago(30), settings, async f => {
      delivered.push(new Map(f));
    });
    const plain = await matchHeads(db, [advisory], ago(30), settings);
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    for (const m of delivered)
      expect(
        [...m.values()].reduce((n, l) => n + l.length, 0)
      ).toBeLessThanOrEqual(5);
    expect(new Map(delivered.flatMap(m => [...m]))).toEqual(plain);
    expect(plain.size).toBe(6);
    // The chunks do not change what a project gets: the one-shot match of all the rows gives the same findings
    const rows = ids.flatMap(projectId =>
      ['1.0.0', '1.0.1'].map(version => ({
        projectId,
        ecosystem: 'npm',
        name: pkg,
        version,
      }))
    );
    const oneShot = matchWithinProjectLimits(rows, [advisory], settings);
    const versions = (m: Map<string, Finding[]>) =>
      new Map(
        [...m].map(([k, v]) => [k, v.map(f => f.version).sort()] as const)
      );
    expect(versions(plain)).toEqual(versions(oneShot));
  });

  it('fills a chunk up to the budget exactly', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    for (let i = 0; i < 6; i++)
      await setHead(await newProject(`e${i}`), 'main', ['1.0.0', '1.0.1']);
    // work 2 per project and a limit of 4: two projects fill a chunk, so 3 calls (a `>=` would make 6)
    const sink = vi.fn(async (_found: Map<string, Finding[]>) => undefined);
    await matchHeads(db, [advisory], ago(30), { page: 1000, limit: 4 }, sink);
    expect(sink.mock.calls.map(c => c[0].size)).toEqual([2, 2, 2]);
  });

  /** `n` open findings of the advisory, on versions `<prefix>.<i>`. */
  const openFindings = (
    projectId: string,
    advisoryId: string,
    n: number,
    prefix = '5.0'
  ) =>
    db.projectFinding.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: pkg,
        version: `${prefix}.${i}`,
        firstSeenAt: ago(5),
        openedAt: ago(5),
        notifiedAt: ago(5),
      })),
    });

  it('closes the stale findings of a project as its rows are read, across page boundaries', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false, '2.0.0');
    const projects: string[] = [];
    // 4 x 450 = 1800 rows: a project crosses the boundary of the first page of 1000
    for (let i = 0; i < 4; i++) {
      const p = await newProject(`b${i}`);
      projects.push(p);
      await openFindings(p, advisory.id, 450);
    }
    writes.resolved.length = 0;
    writes.events.length = 0;
    const recording = driftOn(async (_call, args) => {
      const [strings] = args as [string[]];
      // a page read selects the columns of an open finding; other statements on the table (and the quoted spelling of
      // the listing and the advisories) are not pages
      const text = strings.join(' ');
      if (
        text.includes('SELECT id, "projectId", "advisoryId"') &&
        text.includes('FROM project_findings')
      )
        writes.events.push('page');
    });
    const result = await rematch(1000, recording);
    expect(result.resolved).toBe(1800);
    // one transaction per project, though the third one is read across the boundary of two pages
    expect(writes.resolved).toEqual([450, 450, 450, 450]);
    expect(
      await db.projectFinding.count({
        where: { projectId: { in: projects }, resolvedAt: null },
      })
    ).toBe(0);
    // The first project is closed before the second page is read (not collected and closed at the end)
    const firstResolve = writes.events.findIndex(e => e.startsWith('resolve:'));
    const secondPage = writes.events.indexOf(
      'page',
      writes.events.indexOf('page') + 1
    );
    expect(firstResolve).toBeGreaterThan(-1);
    expect(secondPage).toBeGreaterThan(firstResolve);
  });

  it('closes the stale findings of one project a page at a time', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false, '2.0.0');
    const p = await newProject('big');
    await openFindings(p, advisory.id, 1001);
    writes.resolved.length = 0;
    writes.locks.length = 0;
    const result = await rematch(1000);
    expect(result.resolved).toBe(1001);
    expect(writes.resolved).toEqual([1000, 1]);
    // two transactions for R2, one for R1 (nothing left to close)
    expect(writes.locks.filter(id => id === p)).toHaveLength(3);
  });

  it('closes the vanished findings of one project in one transaction (R1)', async () => {
    pkg = unique('rs-pkg');
    // 1.0.x is still affected (so R2 keeps the findings) but is in no head: R1 closes them
    const advisory = await newAdvisory(false, '9.0.0');
    const p = await newProject('vanished');
    await openFindings(p, advisory.id, 1001, '1.0.0-v');
    writes.locks.length = 0;
    const result = await rematch(1000);
    expect(result.resolved).toBe(1001);
    expect(
      await db.projectFinding.count({
        where: { projectId: p, resolvedAt: null },
      })
    ).toBe(0);
    // R1 takes the project's lock once, whatever the number of findings it closes
    expect(writes.locks.filter(id => id === p)).toHaveLength(1);
  });

  it('orders a page of open findings like the unique index, and a sort-free plan exists when the planner is forced', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    for (let i = 0; i < 3; i++) {
      const p = await newProject(`x${i}`);
      await openFindings(p, advisory.id, 20, '1.0.0-x');
    }
    const seen: Array<{ text: string; values: unknown[] }> = [];
    const capturing = driftOn(async (_call, args) => {
      const [strings, ...values] = args as [string[], ...unknown[]];
      const text = strings.reduce(
        (acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''),
        ''
      );
      if (text.includes('FROM project_findings') && text.includes('ORDER BY'))
        seen.push({ text, values });
    });
    await rematch(1000, capturing);
    expect(seen.length).toBeGreaterThan(0);
    const { text, values } = seen[0]!;
    // This proves that the page order matches the unique index (a sort-free plan exists when the planner is forced).
    // It does not assert the default plan, which the planner chooses (SEC-13). A few rows are sorted whatever the
    // indexes are, so seq scans and sorts are turned off
    const plan = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_sort = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_incremental_sort = off');
      return tx.$queryRawUnsafe(`EXPLAIN (FORMAT JSON) ${text}`, ...values);
    });
    expect(JSON.stringify(plan)).not.toContain('Sort');
  });

  it('resolves a stale finding of a project that is delivered through the sink, once per kind of write', async () => {
    pkg = unique('rs-pkg');
    // Fixed in 2.0.0 now: 1.0.0 still matches, 5.0.0 is in the head but no longer affected
    const advisory = await newAdvisory(false, '2.0.0');
    const p = await newProject('P');
    await setHead(p, 'main', ['1.0.0', '5.0.0']);
    await existing(p, advisory.id, '5.0.0', null);
    writes.locks.length = 0;
    const result = await rematch(1000);
    const rows = await db.projectFinding.findMany({
      where: { projectId: p },
      orderBy: { version: 'asc' },
    });
    expect(rows.map(r => [r.version, r.resolvedAt])).toEqual([
      ['1.0.0', null],
      ['5.0.0', NOW],
    ]);
    expect(result.opened).toBe(1);
    expect(result.resolved).toBe(1);
    // R2, the new matches and R1 each take the project's lock once
    expect(writes.locks.filter(id => id === p)).toHaveLength(3);
  });

  it('writes the stale findings of each project in one statement and holds one project at a time', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false, '2.0.0');
    const projects: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await newProject(`s${i}`);
      projects.push(p);
      for (const v of ['5.0.0', '5.0.1', '5.0.2'])
        await existing(p, advisory.id, v, null);
    }
    writes.resolved.length = 0;
    writes.locks.length = 0;
    const result = await rematch(1000);
    expect(writes.resolved).toEqual([3, 3, 3, 3]);
    expect(result.resolved).toBe(12);
    const open = await db.projectFinding.count({
      where: { projectId: { in: projects }, resolvedAt: null },
    });
    expect(open).toBe(0);
    for (const p of projects)
      expect(writes.locks.filter(id => id === p)).toHaveLength(2); // R2 and R1
  });

  /** The text of the statements a client runs: their strings and the SQL of the fragments they embed. */
  const sqlTexts = () => {
    const texts: string[] = [];
    const hook = async (_call: number, args: unknown[]) => {
      const [strings, ...values] = args as [string[], ...unknown[]];
      const embedded = values.map(v =>
        typeof v === 'object' && v !== null && 'sql' in v
          ? String((v as { sql: string }).sql)
          : ''
      );
      texts.push([...strings, ...embedded].join(' '));
    };
    return { texts, hook };
  };

  it.each([
    [4, false],
    [5, true],
  ])('reads %i pairs with the key form: %s', async (pairs, keys) => {
    pkg = unique('rs-pkg');
    const advisory = withDecoys(await newAdvisory(false), pairs - 1);
    await setHead(await newProject('k'), 'main', ['1.0.0']);
    const { texts, hook } = sqlTexts();
    const found = await matchHeads(driftOn(hook), [advisory], ago(30), {});
    expect(found.size).toBe(1);
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.some(t => t.includes('keys AS MATERIALIZED'))).toBe(keys);
  });

  it('delivers nothing when the rows of a group are gone after the count', async () => {
    pkg = unique('rs-pkg');
    const advisory = await newAdvisory(false);
    const a = await newProject('g');
    await setHead(a, 'main', ['1.0.0', '1.0.1']);
    const gone = driftOn(async call => {
      if (call === 2)
        await db.projectRefHead.deleteMany({ where: { projectId: a } });
    });
    const sink = vi.fn(async () => undefined);
    const found = await matchHeads(gone, [advisory], ago(30), {}, sink);
    expect(found.size).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });
});

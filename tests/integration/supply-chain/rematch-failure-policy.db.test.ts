// @vitest-environment node
/**
 * What a failing project does to a re-match run (ADR-0023 section 5):
 *
 * - R1 is isolated per project: the failure is logged (`kind: 'r1-failed'`), the other projects go on, the failed one is
 *   tried once more at the end, and the run is still re-matched with `vanishedFailed`. Three failures in a row throw.
 * - R2 and the upsert stay fatal, but the other projects are processed first and the first error is thrown at the end
 *   (R1 runs before that). The run stops early after 3 failures in a row or 20 in all.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-failure-policy.db.test.ts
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
import { rematchRun } from '@/app/lib/supply-chain/rematch';
import { logger } from '@/app/lib/monitoring/logger';

// Failures are injected at the three functions of findings.ts that a re-match calls; everything else runs for real
const inject = vi.hoisted(() => ({
  /** Projects whose upsert throws. */
  write: new Set<string>(),
  /** Projects whose R2 close throws. */
  r2: new Set<string>(),
  /** Projects whose R1 throws, and how many more times (Infinity: always). */
  r1: new Map<string, number>(),
  r1Calls: [] as string[],
}));
vi.mock('@/app/lib/supply-chain/findings', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/lib/supply-chain/findings')>();
  return {
    ...real,
    reopenFindings: ((...args: Parameters<typeof real.reopenFindings>) => {
      if (inject.write.has(args[1])) throw new Error(`write ${args[1]}`);
      return real.reopenFindings(...args);
    }) as typeof real.reopenFindings,
    resolveFindingsById: ((
      ...args: Parameters<typeof real.resolveFindingsById>
    ) => {
      if (inject.r2.has(args[1])) throw new Error(`r2 ${args[1]}`);
      return real.resolveFindingsById(...args);
    }) as typeof real.resolveFindingsById,
    resolveVanishedFindings: ((
      ...args: Parameters<typeof real.resolveVanishedFindings>
    ) => {
      const projectId = args[1][0]!;
      inject.r1Calls.push(projectId);
      const left = inject.r1.get(projectId) ?? 0;
      if (left > 0) {
        inject.r1.set(projectId, left - 1);
        throw new Error(`r1 ${projectId}`);
      }
      return real.resolveVanishedFindings(...args);
    }) as typeof real.resolveVanishedFindings,
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2096-06-07T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ECO = 'rematch-failure-test';

describe.skipIf(!url)('re-match: a failing project', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let pkg: string;
  let advisoryId: string;
  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  /**
   * `count` projects (their ids sorted), each with a head that holds pkg 1.0.0 (affected: a new finding) and an open
   * finding for 1.0.9 that is in no head (affected, so R2 keeps it and R1 closes it). `stale` adds an open finding for
   * 9.1.0 (fixed: R2 closes it).
   */
  const world = async (count: number, stale = false) => {
    pkg = unique('fp-pkg');
    advisoryId = unique('GHSA-fp');
    const range = {
      ecosystem: 'npm',
      name: pkg,
      rangeType: 'SEMVER',
      introduced: '0',
      fixed: '9.0.0',
    };
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: false,
        aliases: [],
        raw: {},
        ranges: { create: [range] },
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const n = unique('p');
      const project = await db.supplyChainProject.create({
        data: { teamId, name: n, slug: n },
      });
      ids.push(project.id);
      const set = await db.componentSet.create({
        data: {
          projectId: project.id,
          digest: createHash('sha256').update(randomUUID()).digest('hex'),
          componentCount: 1,
          createdAt: ago(1),
          components: {
            createMany: {
              data: [{ ecosystem: 'npm', name: pkg, version: '1.0.0' }],
            },
          },
        },
      });
      const snapshot = await db.dependencySnapshot.create({
        data: {
          projectId: project.id,
          componentSetId: set.id,
          ref: 'main',
          lockfileKind: 'pnpm-lock',
          createdAt: ago(1),
        },
      });
      await db.projectRefHead.create({
        data: {
          projectId: project.id,
          ref: 'main',
          snapshotId: snapshot.id,
          lastSeenAt: ago(1),
        },
      });
      for (const version of stale ? ['1.0.9', '9.1.0'] : ['1.0.9'])
        await db.projectFinding.create({
          data: {
            projectId: project.id,
            advisoryId,
            ecosystem: 'npm',
            name: pkg,
            version,
            firstSeenAt: ago(5),
            openedAt: ago(5),
            notifiedAt: ago(5),
          },
        });
    }
    return ids.sort();
  };

  const run = () =>
    db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status: 'succeeded',
        startedAt: NOW,
        finishedAt: new Date(NOW.getTime() + 1000),
      },
    });

  const open = (projectId: string, version: string) =>
    db.projectFinding.count({
      where: { projectId, version, resolvedAt: null },
    });
  const rematchedAt = async (runId: string) =>
    (await db.osvSyncRun.findUniqueOrThrow({ where: { id: runId } }))
      .rematchedAt;
  const errors = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map(c => c[1] as { metadata?: Record<string, unknown> });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `fp-${stamp}`, slug: `fp-${stamp}` },
      })
    ).id;
    const { setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue');
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    inject.write.clear();
    inject.r2.clear();
    inject.r1.clear();
    inject.r1Calls.length = 0;
    await db.projectFinding.deleteMany({
      where: { project: { teamId } },
    });
    await db.osvAdvisory.deleteMany({
      where: { id: { startsWith: `GHSA-fp-${stamp}` } },
    });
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

  describe('R1', () => {
    it('is isolated per project: the others close, the run is re-matched with vanishedFailed', async () => {
      const ids = await world(5);
      inject.r1.set(ids[1]!, Infinity);
      const error = vi.spyOn(logger, 'error');
      const info = vi.spyOn(logger, 'info');
      const r = await run();

      const result = await rematchRun(db, r.id, { now: () => NOW });

      expect(result).toMatchObject({
        outcome: 'rematched',
        opened: 5,
        vanishedFailed: 1,
        resolved: 4,
      });
      expect(await rematchedAt(r.id)).not.toBeNull();
      for (const [i, id] of ids.entries())
        expect(await open(id, '1.0.9')).toBe(i === 1 ? 1 : 0);
      const failed = errors(error).filter(
        e => e.metadata?.['kind'] === 'r1-failed'
      );
      // the first pass and the retry
      expect(failed.map(e => e.metadata?.['projectId'])).toEqual([
        ids[1],
        ids[1],
      ]);
      expect(failed[0]!.metadata).toMatchObject({ runId: r.id });
      const finished = info.mock.calls.find(
        c => c[0] === 'Supply-chain re-match finished'
      );
      expect(
        (finished?.[1] as { metadata: Record<string, unknown> }).metadata
      ).toMatchObject({ vanishedFailed: 1 });
    });

    it('tries a failed project once more at the end of the pass', async () => {
      const ids = await world(4);
      inject.r1.set(ids[0]!, 1); // fails once, then works
      const r = await run();

      const result = await rematchRun(db, r.id, { now: () => NOW });

      expect(result.vanishedFailed).toBe(0);
      expect(result.resolved).toBe(4);
      for (const id of ids) expect(await open(id, '1.0.9')).toBe(0);
      // the retry is after all the others
      expect(inject.r1Calls).toEqual([...ids, ids[0]]);
    });

    it('throws after three failures in a row, and the run stays to be done again', async () => {
      const ids = await world(5);
      for (const id of ids) inject.r1.set(id, Infinity);
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `r1 ${ids[2]}`
      );

      expect(inject.r1Calls).toEqual(ids.slice(0, 3));
      expect(await rematchedAt(r.id)).toBeNull();
    });

    it('does not count failures apart as in a row', async () => {
      const ids = await world(5);
      inject.r1.set(ids[0]!, Infinity);
      inject.r1.set(ids[2]!, Infinity);
      const r = await run();

      const result = await rematchRun(db, r.id, { now: () => NOW });

      expect(result.vanishedFailed).toBe(2);
      expect(await rematchedAt(r.id)).not.toBeNull();
    });

    it('does not count the projects of the retry as in a row: 0, 2 and 4 failing for good is still a re-matched run', async () => {
      const ids = await world(5);
      for (const i of [0, 2, 4]) inject.r1.set(ids[i]!, Infinity);
      const r = await run();

      const result = await rematchRun(db, r.id, { now: () => NOW });

      expect(result).toMatchObject({
        outcome: 'rematched',
        vanishedFailed: 3,
        resolved: 2,
      });
      expect(await rematchedAt(r.id)).not.toBeNull();
      // the first pass and the retry
      expect(inject.r1Calls).toEqual([...ids, ids[0], ids[2], ids[4]]);
    });

    it('2 and 4 failing for good: the run is re-matched', async () => {
      const ids = await world(5);
      for (const i of [2, 4]) inject.r1.set(ids[i]!, Infinity);
      const r = await run();

      const result = await rematchRun(db, r.id, { now: () => NOW });

      expect(result.vanishedFailed).toBe(2);
      expect(await rematchedAt(r.id)).not.toBeNull();
    });
  });

  describe('R2 and the upsert', () => {
    it('process the other projects first, run R1, then throw the first error and leave the run undone', async () => {
      const ids = await world(5);
      inject.write.add(ids[1]!);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `write ${ids[1]}`
      );

      expect(await rematchedAt(r.id)).toBeNull();
      for (const [i, id] of ids.entries()) {
        // the new finding of every other project is written, the failed one has none
        expect(await open(id, '1.0.0')).toBe(i === 1 ? 0 : 1);
      }
      // R1 ran for every project R2 looked at, though the run fails
      expect(inject.r1Calls).toEqual(ids);
      const summary = errors(error).find(
        e => e.metadata?.['failed'] !== undefined
      );
      expect(summary?.metadata).toMatchObject({
        runId: r.id,
        failed: 1,
        projectIds: [ids[1]],
      });
    });

    it('a failing R2 close of one project does not stop the others', async () => {
      const ids = await world(4, true);
      inject.r2.add(ids[0]!);
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `r2 ${ids[0]}`
      );

      expect(await rematchedAt(r.id)).toBeNull();
      // (the failed project's stale finding is closed by R1 afterwards: it is in no head, so only the others prove R2)
      for (const id of ids.slice(1)) expect(await open(id, '9.1.0')).toBe(0);
    });

    it('stop early after three failures in a row, with the first error', async () => {
      const ids = await world(8);
      for (const id of ids.slice(0, 3)) inject.write.add(id);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `write ${ids[0]}`
      );

      // the fourth project and the ones after it were not written
      for (const id of ids) expect(await open(id, '1.0.0')).toBe(0);
      const summary = errors(error).find(
        e => e.metadata?.['failed'] !== undefined
      );
      expect(summary?.metadata).toMatchObject({
        failed: 3,
        projectIds: ids.slice(0, 3),
      });
    });

    it('do not stop for failures apart, until there are 20 in all', async () => {
      const ids = await world(46);
      // 0, 2, 4, ... fail: never 3 in a row; the 20th failure is the project 38
      const failing = ids.filter((_, i) => i % 2 === 0 && i <= 38);
      expect(failing).toHaveLength(20);
      for (const id of failing) inject.write.add(id);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `write ${ids[0]}`
      );

      const written = await db.projectFinding.count({
        where: { projectId: { in: ids }, version: '1.0.0' },
      });
      // the odd projects before the 20th failure: 1, 3, ..., 37
      expect(written).toBe(19);
      const summary = errors(error).find(
        e => e.metadata?.['failed'] !== undefined
      );
      expect(summary?.metadata?.['failed']).toBe(20);
      expect(summary?.metadata?.['projectIds']).toEqual(failing);
    }, 120_000);

    it('a run with 19 failures apart goes through to the end', async () => {
      const ids = await world(40);
      const failing = ids.filter((_, i) => i % 2 === 0 && i < 38);
      expect(failing).toHaveLength(19);
      for (const id of failing) inject.write.add(id);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow(
        `write ${ids[0]}`
      );

      // every other project was written: 40 - 19
      const written = await db.projectFinding.count({
        where: { projectId: { in: ids }, version: '1.0.0' },
      });
      expect(written).toBe(21);
      const summary = errors(error).find(
        e => e.metadata?.['failed'] !== undefined
      );
      expect(summary?.metadata?.['failed']).toBe(19);
    }, 120_000);
  });
  describe('many batches, and what is logged and thrown', () => {
    /**
     * `projects` projects and `advisories` advisories of one package, `advisoryBatchSize: 1` makes one batch of each. The
     * heads hold 1.0.0 (new findings) and 9.1.0 (so that R1 keeps the stale findings: only R2 closes them), and every
     * project has a stale (fixed) open finding per advisory.
     */
    const many = async (projects: number, advisories: number) => {
      const name = unique('many-pkg');
      const advisoryIds: string[] = [];
      for (let i = 0; i < advisories; i++) {
        const id = unique('GHSA-fp');
        advisoryIds.push(id);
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
                  name,
                  rangeType: 'SEMVER',
                  introduced: '0',
                  fixed: '9.0.0',
                },
              ],
            },
          },
        });
      }
      const ids: string[] = [];
      for (let i = 0; i < projects; i++) {
        const n = unique('p');
        const project = await db.supplyChainProject.create({
          data: { teamId, name: n, slug: n },
        });
        ids.push(project.id);
        const set = await db.componentSet.create({
          data: {
            projectId: project.id,
            digest: createHash('sha256').update(randomUUID()).digest('hex'),
            componentCount: 2,
            createdAt: ago(1),
            components: {
              createMany: {
                data: ['1.0.0', '9.1.0'].map(version => ({
                  ecosystem: 'npm',
                  name,
                  version,
                })),
              },
            },
          },
        });
        const snapshot = await db.dependencySnapshot.create({
          data: {
            projectId: project.id,
            componentSetId: set.id,
            ref: 'main',
            lockfileKind: 'pnpm-lock',
            createdAt: ago(1),
          },
        });
        await db.projectRefHead.create({
          data: {
            projectId: project.id,
            ref: 'main',
            snapshotId: snapshot.id,
            lastSeenAt: ago(1),
          },
        });
        await db.projectFinding.createMany({
          data: advisoryIds.map(advisoryId => ({
            projectId: project.id,
            advisoryId,
            ecosystem: 'npm',
            name,
            version: '9.1.0',
            firstSeenAt: ago(5),
            openedAt: ago(5),
            notifiedAt: ago(5),
          })),
        });
      }
      return { ids: ids.sort(), name };
    };

    it('one project that fails in every batch does not use up the cap, and the others are still closed in the last batch', async () => {
      const { ids } = await many(3, 22);
      inject.r2.add(ids[0]!);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(
        rematchRun(db, r.id, { now: () => NOW, advisoryBatchSize: 1 })
      ).rejects.toThrow(`r2 ${ids[0]}`);

      // 22 batches: the others have nothing stale left, in the last batch too
      for (const id of ids.slice(1)) expect(await open(id, '9.1.0')).toBe(0);
      // the failed project was skipped after its first failure
      expect(await open(ids[0]!, '9.1.0')).toBe(22);
      const failed = errors(error).filter(
        e => e.metadata?.['projectId'] === ids[0]
      );
      expect(failed).toHaveLength(1);
      expect(await rematchedAt(r.id)).toBeNull();
    });

    it('logs the name of the error with the project, not its message', async () => {
      const { ids } = await many(2, 1);
      inject.r2.add(ids[1]!);
      const error = vi.spyOn(logger, 'error');
      const r = await run();

      await expect(rematchRun(db, r.id, { now: () => NOW })).rejects.toThrow();

      const one = errors(error).find(e => e.metadata?.['projectId'] === ids[1]);
      expect(one?.metadata).toMatchObject({
        runId: r.id,
        projectId: ids[1],
        errorName: 'Error',
      });
      expect(JSON.stringify(one?.metadata)).not.toContain('r2 ');
    });

    it('throws the first collected failure when a read of the batch fails after it, and logs the read error', async () => {
      const { ids } = await many(2, 2);
      inject.write.add(ids[0]!);
      const error = vi.spyOn(logger, 'error');
      const r = await run();
      let batches = 0;
      const reading = new Proxy(db, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== '$queryRaw')
            return typeof v === 'function' ? v.bind(target) : v;
          return (strings: TemplateStringsArray, ...values: unknown[]) => {
            // the reads of the next advisory ids: the first finds the first batch, the second fails
            if (
              strings.join(' ').includes('FROM osv_advisories') &&
              ++batches === 2
            )
              return Promise.reject(new Error('read failed'));
            return (v as (...a: unknown[]) => unknown).call(
              target,
              strings,
              ...values
            );
          };
        },
      });

      await expect(
        rematchRun(reading, r.id, { now: () => NOW, advisoryBatchSize: 1 })
      ).rejects.toThrow(`write ${ids[0]}`);

      expect(
        error.mock.calls.some(
          c => (c[2] as Error | undefined)?.message === 'read failed'
        )
      ).toBe(true);
      expect(await rematchedAt(r.id)).toBeNull();
    });
  });
});

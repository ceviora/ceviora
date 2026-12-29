// @vitest-environment node
/**
 * R1 (`resolveVanishedFindings`) closes the vanished findings in rounds, each bounded by `batch` rows, so that no
 * statement grows with the number of findings that have vanished (SEC-13 / R1 bound; 300,000 closed rows took 9.8 s in
 * one statement, a CI check's statement_timeout is 10 s). The outcome is the same as with one statement.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/resolve-vanished-bound.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  RESOLVE_VANISHED_BATCH,
  resolveVanishedFindings,
  withProjectLock,
} from '@/app/lib/supply-chain/findings';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const NOW = new Date('2097-03-04T05:06:07Z');

describe.skipIf(!url)('R1 closes vanished findings in bounded rounds', () => {
  let db: PrismaClient;
  let teamId: string;
  const stamp = Date.now();
  const advisoryId = `GHSA-r1-${stamp}`;
  let counter = 0;

  const newProject = async (kept: number, vanished: number) => {
    const n = `r1-${stamp}-${++counter}`;
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
    });
    const versions = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}.${i}`);
    // The head holds `kept` versions; `vanished` more findings have a version that is in no head
    const set = await db.componentSet.create({
      data: {
        projectId: project.id,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: kept,
        components: {
          createMany: {
            data: versions('1.0.0-keep', kept).map(version => ({
              ecosystem: 'npm',
              name: 'r1-pkg',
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
        ref: 'refs/heads/main',
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.create({
      data: {
        projectId: project.id,
        ref: 'refs/heads/main',
        snapshotId: snapshot.id,
      },
    });
    await db.projectFinding.createMany({
      data: [
        ...versions('1.0.0-keep', kept),
        ...versions('1.0.0-gone', vanished),
      ].map(version => ({
        projectId: project.id,
        advisoryId,
        ecosystem: 'npm',
        name: 'r1-pkg',
        version,
      })),
    });
    return project.id;
  };

  const open = (projectId: string, version?: string) =>
    db.projectFinding.count({
      where: {
        projectId,
        resolvedAt: null,
        ...(version ? { version: { startsWith: version } } : {}),
      },
    });

  /** R1 under the project lock, with the statements it sends counted (and the number of ids each update carries). */
  const run = async (projectIds: string[], batch?: number) => {
    const reads: number[] = [];
    const updates: number[] = [];
    const resolved = await withProjectLock(db, projectIds[0]!, async tx => {
      const counting = new Proxy(tx, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop === '$queryRaw')
            return async (...args: unknown[]) => {
              const rows = (await (
                v as (...a: unknown[]) => Promise<unknown[]>
              ).apply(target, args)) as unknown[];
              reads.push(rows.length);
              return rows;
            };
          if (prop === '$executeRaw')
            return async (...args: unknown[]) => {
              const n = await (v as (...a: unknown[]) => Promise<number>).apply(
                target,
                args
              );
              updates.push(n);
              return n;
            };
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      return resolveVanishedFindings(counting, projectIds, NOW, batch);
    });
    return { resolved, reads, updates };
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    teamId = (
      await db.team.create({
        data: { name: `r1-${stamp}`, slug: `r1-${stamp}` },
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
  });

  afterAll(async () => {
    if (!db) return;
    await db.projectFinding.deleteMany({ where: { advisoryId } });
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('is bounded by 10,000 rows per statement by default', () => {
    expect(RESOLVE_VANISHED_BATCH).toBe(10_000);
  });

  it('closes every vanished finding in rounds of at most the batch, and keeps the ones in a head', async () => {
    const project = await newProject(7, 45);
    const { resolved, reads, updates } = await run([project], 10);
    expect(resolved).toBe(45);
    // 45 = 10 + 10 + 10 + 10 + 5: the last round is short and ends it, no round is empty
    expect(reads).toEqual([10, 10, 10, 10, 5]);
    expect(updates).toEqual([10, 10, 10, 10, 5]);
    expect(await open(project, '1.0.0-gone')).toBe(0);
    expect(await open(project, '1.0.0-keep')).toBe(7);
  });

  it('ends with one more (empty) read when the last round is exactly full', async () => {
    const project = await newProject(3, 20);
    const { resolved, reads } = await run([project], 10);
    expect(resolved).toBe(20);
    expect(reads).toEqual([10, 10, 0]);
    expect(await open(project)).toBe(3);
  });

  it('does a single read and no update when nothing has vanished, and is a no-op without projects', async () => {
    const project = await newProject(5, 0);
    const { resolved, reads, updates } = await run([project], 10);
    expect(resolved).toBe(0);
    expect(reads).toEqual([0]);
    expect(updates).toEqual([]);
    const none = await run([project]);
    expect(none.resolved).toBe(0);
    await withProjectLock(db, project, async tx => {
      expect(await resolveVanishedFindings(tx, [], NOW, 10)).toBe(0);
    });
  });

  it('bounds the rounds of each project, and does not touch a project that is not listed', async () => {
    const a = await newProject(2, 13);
    const b = await newProject(4, 12);
    const c = await newProject(1, 9);
    const { resolved, reads } = await run([a, b], 10);
    expect(resolved).toBe(25);
    // each project in its own rounds: 13 = 10 + 3 and 12 = 10 + 2
    expect([...reads].sort((x, y) => x - y)).toEqual([2, 3, 10, 10]);
    expect(await open(a, '1.0.0-gone')).toBe(0);
    expect(await open(b, '1.0.0-gone')).toBe(0);
    expect(await open(c, '1.0.0-gone')).toBe(9);
  });

  it('closes the rows with the time of the call, and leaves the already resolved ones as they were', async () => {
    const project = await newProject(1, 4);
    const earlier = new Date('2096-01-01T00:00:00Z');
    await db.projectFinding.updateMany({
      where: { projectId: project, version: '1.0.0-gone.0' },
      data: { resolvedAt: earlier },
    });
    const { resolved } = await run([project], 2);
    expect(resolved).toBe(3);
    const rows = await db.projectFinding.findMany({
      where: { projectId: project, version: { startsWith: '1.0.0-gone' } },
      select: { version: true, resolvedAt: true },
    });
    for (const r of rows)
      expect(r.resolvedAt).toEqual(
        r.version === '1.0.0-gone.0' ? earlier : NOW
      );
  });
});

/**
 * The one-off rollout steps of the openedAt / rematchedAt schema (ADR-0023 §5「反映の手順」).
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<throwaway db> \
 *     pnpm exec vitest run tests/integration/supply-chain/rollout.db.test.ts
 * Touches only the rows it creates (the push time T is unique to this file, the run ids are its own).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ro-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!url)('supply-chain rollout steps', () => {
  let db: PrismaClient;
  let rollout: typeof import('@/app/lib/supply-chain/rollout');
  let teamId: string;
  let projectId: string;
  const advisoryId = `MAL-${tag}`.slice(0, 64);
  // A push time that no other row can hold.
  const pushedAt = new Date(
    Date.UTC(2001, 0, 1, 0, 0, Math.floor(Math.random() * 59))
  );
  const firstSeen = new Date('2000-06-01T00:00:00Z');

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 3 });
    rollout = await import('@/app/lib/supply-chain/rollout');
    const team = await db.team.create({ data: { name: tag, slug: tag } });
    teamId = team.id;
    projectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'p', slug: 'p' },
      })
    ).id;
    await db.osvAdvisory.create({
      data: { id: advisoryId, modified: new Date(), aliases: [], raw: {} },
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: teamId } }); // cascades to the project and its findings
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: tag.slice(0, 64) } });
    await db.$disconnect();
  });

  const finding = (version: string, openedAt: Date, notifiedAt: Date | null) =>
    db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: 'evil',
        version,
        firstSeenAt: firstSeen,
        openedAt,
        notifiedAt,
      },
    });

  it('puts firstSeenAt back only on the rows that hold the push time, and is safe to run twice', async () => {
    await finding('1.0.0', pushedAt, new Date('2000-06-02T00:00:00Z'));
    await finding('1.0.1', pushedAt, null);
    // A row whose openedAt was already set by the app (a reopen) must not be touched.
    const reopenedAt = new Date('2001-02-01T00:00:00Z');
    await finding('1.0.2', reopenedAt, new Date('2000-06-02T00:00:00Z'));

    expect(await rollout.backfillOpenedAt(db, pushedAt, false)).toBe(2); // dry-run counts
    expect(
      await db.projectFinding.count({
        where: { projectId, openedAt: pushedAt },
      })
    ).toBe(2); // dry-run changed nothing

    expect(await rollout.backfillOpenedAt(db, pushedAt, true)).toBe(2);
    expect(await rollout.backfillOpenedAt(db, pushedAt, true)).toBe(0); // second run: nothing left

    const rows = await db.projectFinding.findMany({
      where: { projectId },
      orderBy: { version: 'asc' },
    });
    expect(rows.map(r => r.openedAt.toISOString())).toEqual([
      firstSeen.toISOString(),
      firstSeen.toISOString(),
      reopenedAt.toISOString(),
    ]);
  });

  it('counts the open findings that were notified before their openedAt', async () => {
    const before = await rollout.countOpenedAtGaps(db);
    await finding(
      '2.0.0',
      new Date('2001-03-01T00:00:00Z'),
      new Date('2001-02-01T00:00:00Z')
    );
    expect(await rollout.countOpenedAtGaps(db)).toBe(before + 1);
  });

  it('marks the runs that have no rematchedAt, using finishedAt or else startedAt', async () => {
    const eco = tag.slice(0, 64);
    const finished = await db.osvSyncRun.create({
      data: {
        ecosystem: eco,
        status: 'succeeded',
        startedAt: new Date('2001-01-01T00:00:00Z'),
        finishedAt: new Date('2001-01-01T00:10:00Z'),
      },
    });
    const running = await db.osvSyncRun.create({
      data: {
        ecosystem: eco,
        status: 'failed',
        startedAt: new Date('2001-01-02T00:00:00Z'),
      },
    });
    const done = new Date('2001-01-03T00:00:00Z');
    const already = await db.osvSyncRun.create({
      data: {
        ecosystem: eco,
        status: 'succeeded',
        startedAt: done,
        rematchedAt: done,
      },
    });

    expect(
      await rollout.markExistingRunsRematched(db, false)
    ).toBeGreaterThanOrEqual(2);
    expect(
      (await db.osvSyncRun.findUniqueOrThrow({ where: { id: finished.id } }))
        .rematchedAt
    ).toBeNull(); // dry-run changed nothing

    await rollout.markExistingRunsRematched(db, true);
    const get = (id: string) =>
      db.osvSyncRun.findUniqueOrThrow({ where: { id } });
    expect((await get(finished.id)).rematchedAt?.toISOString()).toBe(
      '2001-01-01T00:10:00.000Z'
    );
    expect((await get(running.id)).rematchedAt?.toISOString()).toBe(
      '2001-01-02T00:00:00.000Z'
    );
    expect((await get(already.id)).rematchedAt?.toISOString()).toBe(
      done.toISOString()
    );
  });
});

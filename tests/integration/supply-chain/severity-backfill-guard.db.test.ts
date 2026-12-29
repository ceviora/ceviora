// @vitest-environment node
/**
 * The severity backfill against a real PostgreSQL, for what the other file's whole-second clock cannot show (ADR-0023
 * section 5; CRO-5 and CRO-6 of #481):
 * - the guard compares `modified` and `syncedAt` to the millisecond, whatever the session's time zone: a row whose
 *   times carry milliseconds is written, and the same row is left alone once the sync stored a later version of it;
 * - `--apply` counts the rows written, without the findings it skipped as held by another writer, so the check that the
 *   backfill is complete is a dry-run.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/severity-backfill-guard.db.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  clearCheckDb,
  closeCheckDb,
  newCheckProject,
  openCheckDb,
  type CheckDb,
} from './check-db-fixture';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Times with milliseconds, as a sync run's startedAt has them
const SYNCED = new Date('2097-04-01T12:00:00.123Z');
const MODIFIED = new Date('2097-03-31T08:30:00.987Z');
const V31_MEDIUM = 'CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:U/C:L/I:L/A:N'; // 4.6
const V31_CRITICAL = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'; // 9.8

describe.skipIf(!url)('the severity backfill guard and its counts', () => {
  let fx: CheckDb;
  let db: PrismaClient;
  let rollout: typeof import('@/app/lib/supply-chain/rollout');
  let stamp: number;
  let counter = 0;
  const advisoryIds: string[] = [];

  /** An advisory as it stood before the writers: the severity columns are NULL. */
  const oldAdvisory = async (name: string) => {
    const id = `CVE-${stamp}-${++counter}`;
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: MODIFIED,
        syncedAt: SYNCED,
        isMalicious: false,
        aliases: [],
        summary: `advisory for ${name}`,
        raw: { id, severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }] },
        ranges: {
          create: [
            { ecosystem: 'npm', name, rangeType: 'SEMVER', introduced: '0' },
          ],
        },
      },
    });
    return id;
  };

  const columnsOf = (id: string) =>
    db.osvAdvisory.findUniqueOrThrow({
      where: { id },
      select: { severity: true, severitySource: true, syncedAt: true },
    });

  beforeAll(async () => {
    stamp = Date.now();
    fx = await openCheckDb(url as string, 'sevguard', stamp);
    db = fx.db;
    rollout = await import('@/app/lib/supply-chain/rollout');
  });
  afterEach(async () => {
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAffectedRange.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await clearCheckDb(fx, advisoryIds);
  });
  afterAll(async () => {
    await closeCheckDb(fx);
  });

  for (const zone of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
    it(`writes a row whose times carry milliseconds, in a session at ${zone} (CRO-6)`, async () => {
      const id = await oldAdvisory(`pkg-${zone}`);
      // Every connection of this client starts in the zone (a SET on the shared pool would reach one connection only)
      const { createPrismaClient } = await import('@/lib/prisma-client');
      const zoned = createPrismaClient(
        {},
        { connectionString: url, max: 2, options: `-c TimeZone=${zone}` }
      );
      try {
        const [{ TimeZone }] = await zoned.$queryRaw<
          Array<{ TimeZone: string }>
        >`SHOW TimeZone`;
        expect(TimeZone).toBe(zone);
        await rollout.backfillAdvisorySeverity(zoned, true);
      } finally {
        await zoned.$disconnect();
      }
      expect(await columnsOf(id)).toEqual({
        severity: 2,
        severitySource: 'cvss',
        syncedAt: SYNCED,
      });
    });
  }

  it('leaves a row alone when the sync stored a version one millisecond later after the read (CRO-6)', async () => {
    const id = await oldAdvisory('pkg-race-ms');
    const later = new Date(SYNCED.getTime() + 1);
    let interleaved = false;
    const racing = {
      $queryRaw: db.$queryRaw.bind(db),
      $executeRaw: (async (...args: unknown[]) => {
        if (!interleaved) {
          interleaved = true;
          await db.osvAdvisory.update({
            where: { id },
            data: {
              syncedAt: later,
              raw: { id, severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }] },
              severity: 4,
              severitySource: 'cvss',
              cvss: [{ version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 }],
            },
          });
        }
        return (db.$executeRaw as (...a: unknown[]) => Promise<number>)(
          ...args
        );
      }) as PrismaClient['$executeRaw'],
    };

    await rollout.backfillAdvisorySeverity(racing, true);

    expect(interleaved).toBe(true);
    expect(await columnsOf(id)).toEqual({
      severity: 4,
      severitySource: 'cvss',
      syncedAt: later,
    });
  });

  it('--apply does not count a finding it skipped as held; a dry-run does (CRO-5)', async () => {
    const name = 'pkg-held';
    const id = await oldAdvisory(name);
    await rollout.backfillAdvisorySeverity(db, true);
    const p = await newCheckProject(db, fx.teamId, `sevguard-${stamp}`);
    const finding = await db.projectFinding.create({
      data: {
        projectId: p.projectId,
        advisoryId: id,
        ecosystem: 'npm',
        name,
        version: '1.0.0',
        isMalicious: false,
        openedAt: SYNCED,
      },
    });

    const severityOfFinding = async () =>
      (
        await db.projectFinding.findUniqueOrThrow({
          where: { id: finding.id },
          select: { severity: true },
        })
      ).severity;
    // Another file's rows may be in the database too (CRO-1 of this PR): count from what differs before the lock
    const before = await rollout.backfillFindingSeverity(db, false);
    expect(before).toBeGreaterThanOrEqual(1);

    await db.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM project_findings WHERE id = ${finding.id} FOR UPDATE`;
        const applied = await rollout.backfillFindingSeverity(db, true);
        // The held row is neither written nor counted as written, and a dry-run still counts it
        expect(await severityOfFinding()).toBeNull();
        expect(applied).toBeLessThanOrEqual(before - 1);
        expect(await rollout.backfillFindingSeverity(db, false)).toBe(1);
      },
      { timeout: 30_000 }
    );

    await rollout.backfillFindingSeverity(db, true);
    expect(await severityOfFinding()).toBe(2);
    expect(await rollout.backfillFindingSeverity(db, false)).toBe(0);
  });
});

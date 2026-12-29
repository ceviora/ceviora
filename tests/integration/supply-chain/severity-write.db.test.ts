// @vitest-environment node
/**
 * The writers of the severity columns against a real PostgreSQL (ADR-0023 section 5, PR-2 of decision 01a265da):
 * the sync stores the advisory's severity computed from its record (and follows a later version of it), a CI check and a
 * re-match copy the rank to the findings they write, a reopen copies the advisory's rank at that time, a malicious
 * advisory's finding never gets a rank on any of the three paths, and the backfill (`rollout severity`) fills rows
 * written before without moving `syncedAt`, repairs a value outside the schema, never overwrites what the sync stored
 * after it read a row, skips findings another writer has locked, and reports 0 and 0 when it is complete.
 *
 *   docker run -d --rm --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/severity-write.db.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type {
  ModifiedEntry,
  OsvSource,
} from '@/app/lib/supply-chain/osv-source';
import {
  clearCheckDb,
  closeCheckDb,
  newCheckProject,
  openCheckDb,
  type CheckDb,
} from './check-db-fixture';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the real clock and from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2097-03-01T12:00:00Z');
const HOUR = 60 * 60 * 1000;

const V31_CRITICAL = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'; // 9.8
const V31_MEDIUM = 'CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:U/C:L/I:L/A:N'; // 4.6

describe.skipIf(!url)('the writers of the severity columns', () => {
  let fx: CheckDb;
  let db: PrismaClient;
  let stamp: number;
  let counter = 0;
  let rematchRun: typeof import('@/app/lib/supply-chain/rematch').rematchRun;
  let rollout: typeof import('@/app/lib/supply-chain/rollout');
  let runOsvSync: typeof import('@/app/lib/supply-chain/osv-sync').runOsvSync;
  let advisorySeverity: typeof import('@/app/lib/supply-chain/cvss').advisorySeverity;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;
  const newProject = () => newCheckProject(db, fx.teamId, unique('sev'));
  type Project = Awaited<ReturnType<typeof newProject>>;

  const syncRun = (startedAt = NOW) =>
    db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 1000),
      },
    });

  /** An advisory as stored; `columns: false` leaves the severity columns NULL (a row written before the writers). */
  const newAdvisory = async (
    name: string,
    opts: {
      malicious?: boolean;
      severity?: number | null;
      syncedAt?: Date;
      raw?: object;
      columns?: boolean;
    } = {}
  ) => {
    const id = unique(opts.malicious ? 'MAL' : 'GHSA');
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: opts.syncedAt ?? NOW,
        syncedAt: opts.syncedAt ?? NOW,
        isMalicious: opts.malicious ?? false,
        aliases: [],
        summary: `advisory for ${name}`,
        raw: (opts.raw ?? {}) as never,
        ...(opts.columns === false
          ? {}
          : {
              severity: opts.severity ?? null,
              severitySource: opts.severity == null ? null : 'ghsa',
              cvss: [],
            }),
        ranges: {
          create: [
            { ecosystem: 'npm', name, rangeType: 'SEMVER', introduced: '0' },
          ],
        },
      },
    });
    return id;
  };

  const check = (p: Project, packages: Array<[string, string]>, now = NOW) =>
    fx.service.runCheck(
      db,
      { projectId: p.projectId, tokenId: p.tokenId, now } as never,
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        components: packages.map(([name, version]) => ({
          ecosystem: 'npm',
          name,
          version,
          direct: true,
          dev: false,
        })),
      } as never
    );

  const severityOf = async (projectId: string) =>
    new Map(
      (
        await db.projectFinding.findMany({
          where: { projectId },
          select: { advisoryId: true, severity: true },
        })
      ).map(r => [r.advisoryId, r.severity])
    );

  const columnsOf = (id: string) =>
    db.osvAdvisory.findUniqueOrThrow({
      where: { id },
      select: {
        severity: true,
        severitySource: true,
        cvss: true,
        syncedAt: true,
      },
    });

  /** A record as OSV serves it, with one affected npm package. */
  const osvRecord = (id: string, modified: Date, extra: object) => ({
    id,
    modified: modified.toISOString(),
    ...extra,
    affected: [
      { package: { ecosystem: 'npm', name: `pkg-${id}` }, versions: ['1.0.0'] },
    ],
  });

  const sync = async (records: Map<string, Record<string, unknown>>) => {
    const source: OsvSource = {
      listIndex: async () =>
        [...records.values()].map((r): ModifiedEntry => ({
          id: r.id as string,
          modified: new Date(r.modified as string),
        })),
      fetchRecord: async (_ecosystem: string, id: string) =>
        records.get(id) ?? null,
    };
    await runOsvSync({ db, source, ecosystem: 'npm', attempts: 1 });
  };

  beforeAll(async () => {
    stamp = Date.now();
    fx = await openCheckDb(url as string, 'sev', stamp);
    db = fx.db;
    ({ rematchRun } = await import('@/app/lib/supply-chain/rematch'));
    rollout = await import('@/app/lib/supply-chain/rollout');
    ({ runOsvSync } = await import('@/app/lib/supply-chain/osv-sync'));
    ({ advisorySeverity } = await import('@/app/lib/supply-chain/cvss'));
  });
  afterEach(async () => {
    // What the sync writes besides the advisory, which clearCheckDb does not remove
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAffectedRange.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAffectedVersion.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisoryEcosystem.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await clearCheckDb(fx, advisoryIds);
    await db.osvSyncRun.deleteMany({ where: { ecosystem: 'npm' } });
  });
  afterAll(async () => {
    await closeCheckDb(fx);
  });

  it('the sync stores the severity computed from the record, with an array in cvss even when unknown', async () => {
    const ghsa = unique('GHSA');
    const plain = unique('GHSA');
    const mal = unique('MAL');
    advisoryIds.push(ghsa, plain, mal);
    await sync(
      new Map([
        [
          ghsa,
          osvRecord(ghsa, NOW, {
            database_specific: { severity: 'MODERATE' },
            severity: [
              { type: 'CVSS_V3', score: '=HYPERLINK("x")' },
              { type: 'CVSS_V3', score: V31_CRITICAL },
            ],
          }),
        ],
        [plain, osvRecord(plain, NOW, {})],
        [
          mal,
          osvRecord(mal, NOW, {
            database_specific: { severity: 'CRITICAL' },
            severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
          }),
        ],
      ])
    );

    expect(await columnsOf(ghsa)).toMatchObject({
      severity: 2,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 }],
    });
    expect(await columnsOf(plain)).toMatchObject({
      severity: null,
      severitySource: null,
      cvss: [],
    });
    expect(await columnsOf(mal)).toMatchObject({
      severity: null,
      severitySource: null,
      cvss: [],
    });
  });

  it('the sync follows a later version of a record (the update side of the upsert, CRO-4)', async () => {
    const id = unique('GHSA');
    advisoryIds.push(id);
    await sync(
      new Map([
        [id, osvRecord(id, NOW, { database_specific: { severity: 'LOW' } })],
      ])
    );
    expect(await columnsOf(id)).toMatchObject({ severity: 1 });

    await sync(
      new Map([
        [
          id,
          osvRecord(id, new Date(NOW.getTime() + HOUR), {
            database_specific: { severity: 'CRITICAL' },
            severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
          }),
        ],
      ])
    );
    expect(await columnsOf(id)).toMatchObject({
      severity: 4,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31_MEDIUM, baseScore: 4.6 }],
    });
  });

  it('a CI check copies the advisory rank to the findings it opens, never to a malicious one even with a rank (CRO-3)', async () => {
    await syncRun();
    const name = unique('pkg');
    const high = await newAdvisory(name, { severity: 3 });
    const unknown = await newAdvisory(name, { severity: null });
    // A rank on a malicious advisory (the writers never store one): the finding must still not copy it
    const malicious = await newAdvisory(name, { malicious: true, severity: 4 });
    const p = await newProject();

    await check(p, [[name, '1.0.0']]);

    const sev = await severityOf(p.projectId);
    expect(sev.get(high)).toBe(3);
    expect(sev.get(unknown)).toBeNull();
    expect(sev.has(malicious)).toBe(true);
    expect(sev.get(malicious)).toBeNull();
  });

  it('a reopen copies the advisory rank at that time, and none for a malicious advisory (CRO-3)', async () => {
    await syncRun();
    const name = unique('pkg');
    const id = await newAdvisory(name, { severity: 2 });
    const malicious = await newAdvisory(name, { malicious: true });
    const p = await newProject();
    await check(p, [[name, '1.0.0']]);
    await db.projectFinding.updateMany({
      where: { projectId: p.projectId },
      data: { resolvedAt: NOW },
    });
    await db.osvAdvisory.update({ where: { id }, data: { severity: 4 } });
    await db.osvAdvisory.update({
      where: { id: malicious },
      data: { severity: 4, severitySource: 'ghsa' },
    });

    await check(p, [[name, '1.0.0']], new Date(NOW.getTime() + HOUR));

    const rows = await db.projectFinding.findMany({
      where: { projectId: p.projectId },
      select: { resolvedAt: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.resolvedAt === null)).toBe(true);
    const sev = await severityOf(p.projectId);
    expect(sev.get(id)).toBe(4);
    expect(sev.get(malicious)).toBeNull();
  });

  it('a re-match makes an open finding follow its advisory rank, opens new ones with the rank, and none for a malicious one (CRO-3)', async () => {
    await syncRun(new Date(NOW.getTime() - 2 * HOUR));
    const name = unique('pkg');
    const first = await newAdvisory(name, {
      severity: 2,
      syncedAt: new Date(NOW.getTime() - 2 * HOUR),
    });
    const p = await newProject();
    await check(p, [[name, '1.0.0']]);

    const later = new Date(NOW.getTime() + HOUR);
    const run = await syncRun(later);
    const second = await newAdvisory(name, { severity: 1, syncedAt: later });
    const malicious = await newAdvisory(name, {
      malicious: true,
      severity: 4,
      syncedAt: later,
    });
    await db.osvAdvisory.update({
      where: { id: first },
      data: { severity: 4, syncedAt: later },
    });
    await rematchRun(db, run.id, { now: () => later });

    const sev = await severityOf(p.projectId);
    expect(sev.get(first)).toBe(4);
    expect(sev.get(second)).toBe(1);
    expect(sev.has(malicious)).toBe(true);
    expect(sev.get(malicious)).toBeNull();
  });

  it('the backfill fills the rows written before, repairs a value outside the schema, keeps syncedAt, and a second run reports 0 and 0', async () => {
    await syncRun();
    const name = unique('pkg');
    const syncedAt = new Date(NOW.getTime() - 5 * HOUR);
    // As the rows stood before the writers: the columns are NULL
    const label = await newAdvisory(name, {
      columns: false,
      syncedAt,
      raw: {
        id: 'GHSA-x',
        database_specific: { severity: 'HIGH' },
        severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
      },
    });
    const none = await newAdvisory(name, { columns: false, syncedAt, raw: {} });
    // A value out of range is computed again
    const tampered = await newAdvisory(name, {
      severity: 7,
      syncedAt,
      raw: {
        id: 'CVE-x',
        severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
      },
    });
    // A value out of range whose record gives unknown: it still differs from unknown (CRO-2, TPA-2)
    const tamperedUnknown = await newAdvisory(name, {
      severity: 9,
      syncedAt,
      raw: {},
    });
    const p = await newProject();
    const ids = [label, none, tampered, tamperedUnknown];
    await db.projectFinding.createMany({
      data: ids.map(advisoryId => ({
        projectId: p.projectId,
        advisoryId,
        ecosystem: 'npm',
        name,
        version: '1.0.0',
        isMalicious: false,
        openedAt: NOW,
      })),
    });
    // Another file's advisories may be in the database too: compare what this test's rows add
    const before = await rollout.backfillSeverity(db, false);
    expect(before.advisories).toBeGreaterThanOrEqual(4);

    const applied = await rollout.backfillSeverity(db, true);
    expect(applied.advisories).toBe(before.advisories);

    expect(await columnsOf(label)).toMatchObject({
      severity: 3,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31_MEDIUM, baseScore: 4.6 }],
    });
    expect(await columnsOf(none)).toMatchObject({
      severity: null,
      severitySource: null,
      cvss: [],
    });
    expect(await columnsOf(tampered)).toMatchObject({
      severity: 4,
      severitySource: 'cvss',
    });
    expect(await columnsOf(tamperedUnknown)).toMatchObject({
      severity: null,
      severitySource: null,
      cvss: [],
    });
    for (const id of ids)
      expect((await columnsOf(id)).syncedAt.getTime()).toBe(syncedAt.getTime());

    const sev = await severityOf(p.projectId);
    expect(sev.get(label)).toBe(3);
    expect(sev.get(none)).toBeNull();
    expect(sev.get(tampered)).toBe(4);
    expect(sev.get(tamperedUnknown)).toBeNull();

    expect(await rollout.backfillSeverity(db, true)).toEqual({
      advisories: 0,
      findings: 0,
    });
    expect(await rollout.backfillSeverity(db, false)).toEqual({
      advisories: 0,
      findings: 0,
    });
  });

  it('the backfill works in rounds smaller than the rows', async () => {
    const name = unique('pkg');
    const ids = [];
    for (let i = 0; i < 5; i++)
      ids.push(
        await newAdvisory(name, {
          columns: false,
          raw: {
            id: 'CVE-x',
            severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
          },
        })
      );
    const p = await newProject();
    await db.projectFinding.createMany({
      data: ids.map(advisoryId => ({
        projectId: p.projectId,
        advisoryId,
        ecosystem: 'npm',
        name,
        version: '1.0.0',
        isMalicious: false,
        openedAt: NOW,
      })),
    });
    await rollout.backfillSeverity(db, true, 2);
    const rows = await db.osvAdvisory.findMany({
      where: { id: { in: ids } },
      select: { severity: true },
    });
    expect(rows.map(r => r.severity)).toEqual([2, 2, 2, 2, 2]);
    expect([...(await severityOf(p.projectId)).values()]).toEqual([
      2, 2, 2, 2, 2,
    ]);
    expect(await rollout.backfillSeverity(db, false, 2)).toEqual({
      advisories: 0,
      findings: 0,
    });
  });

  it('the backfill does not overwrite what the sync stored after the backfill read the row (CRO-1, TPA-1)', async () => {
    const name = unique('pkg');
    const id = await newAdvisory(name, {
      columns: false,
      raw: { id: 'CVE-x', severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }] },
    });
    const newer = new Date(NOW.getTime() + HOUR);
    const synced = {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 }],
    };
    let interleaved = false;
    // The sync stores a new version of the record between the backfill's read and its write
    const racing = {
      $queryRaw: db.$queryRaw.bind(db),
      $executeRaw: (async (...args: unknown[]) => {
        if (!interleaved) {
          interleaved = true;
          await db.osvAdvisory.update({
            where: { id },
            data: {
              modified: newer,
              syncedAt: newer,
              raw: {
                id: 'CVE-x',
                severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
              },
              ...synced,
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
    expect(await columnsOf(id)).toMatchObject({ ...synced, syncedAt: newer });
  });

  it('the backfill reads the same severity from its projection of the record as from the whole record (SEC-2, TPA-5)', async () => {
    const name = unique('pkg');
    const records = [
      {
        id: 'GHSA-p',
        database_specific: { severity: 'HIGH', other: 'x'.repeat(1000) },
        severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
        details: 'y'.repeat(5000),
      },
      { id: 'CVE-p', severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }] },
      { id: 'GHSA-q', database_specific: 'not an object' },
      { id: 'MAL-p', severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }] },
      {},
    ];
    const ids = [];
    for (const raw of records)
      ids.push(await newAdvisory(name, { columns: false, raw }));
    const rows = await db.$queryRaw<Array<{ input: unknown; raw: unknown }>>`
      SELECT ${rollout.SEVERITY_INPUT_SQL} AS input, raw FROM osv_advisories
      WHERE id = ANY(${ids}::text[])`;
    expect(rows).toHaveLength(records.length);
    expect(
      rows.filter(r => advisorySeverity(r.raw).severity !== null)
    ).toHaveLength(2);
    for (const r of rows)
      expect(advisorySeverity(r.input)).toEqual(advisorySeverity(r.raw));
  });

  it('the backfill skips a finding another writer has locked, and the next run takes it (TPA-4)', async () => {
    const name = unique('pkg');
    const id = await newAdvisory(name, { severity: 3 });
    const p = await newProject();
    const finding = await db.projectFinding.create({
      data: {
        projectId: p.projectId,
        advisoryId: id,
        ecosystem: 'npm',
        name,
        version: '1.0.0',
        isMalicious: false,
        openedAt: NOW,
      },
    });

    await db.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM project_findings WHERE id = ${finding.id} FOR UPDATE`;
        // Runs on another connection of the pool while the row is locked
        await rollout.backfillFindingSeverity(db, true);
        expect((await severityOf(p.projectId)).get(id)).toBeNull();
      },
      { timeout: 30_000 }
    );

    await rollout.backfillFindingSeverity(db, true);
    expect((await severityOf(p.projectId)).get(id)).toBe(3);
  });
});

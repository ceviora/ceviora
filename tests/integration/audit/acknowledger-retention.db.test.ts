// @vitest-environment node
/**
 * The removal of the link between a confirmation and the person (ADR-0023 section 5) against a real PostgreSQL: the
 * boundary of the period, the three tables, what does not change, the period of the audit log's security retention, the
 * switch, a row that another transaction holds, a finding that comes back, and the bound of a run.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/audit/acknowledger-retention.db.test.ts
 */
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
import { unlinkOldAcknowledgers } from '@/app/lib/audit/acknowledger-retention';
import { reopenFindings } from '@/app/lib/supply-chain/findings';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
// Far from the other files, and a fixed `now`: every date below is relative to it
const NOW = new Date('2098-03-04T05:06:07.000Z');
const CUTOFF = new Date(NOW.getTime() - 365 * DAY);
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describe.skipIf(!url)(
  'removal of the acknowledging person after a period',
  () => {
    let db: PrismaClient;
    let teamId: string;
    let vendorId: string;
    const stamp = Date.now();
    let seq = 0;
    const userIds: string[] = [];
    const advisoryIds: string[] = [];

    const user = async () => {
      const u = await db.user.create({
        data: { email: `ar-${stamp}-${++seq}@example.test`, passwordHash: 'x' },
      });
      userIds.push(u.id);
      return u.id;
    };
    const project = async () => {
      const n = `ar-${stamp}-${++seq}`;
      return (
        await db.supplyChainProject.create({
          data: { teamId, name: n, slug: n },
        })
      ).id;
    };
    const advisory = async () => {
      const id = `GHSA-ar-${stamp}-${++seq}`;
      advisoryIds.push(id);
      await db.osvAdvisory.create({
        data: {
          id,
          modified: NOW,
          syncedAt: NOW,
          isMalicious: true,
          aliases: [],
          raw: {},
        },
      });
      return id;
    };
    const finding = async (
      projectId: string,
      o: { by?: string | null; at?: Date | null; resolved?: boolean } = {}
    ) =>
      db.projectFinding.create({
        data: {
          projectId,
          advisoryId: await advisory(),
          ecosystem: 'npm',
          name: 'left-pad',
          version: '1.0.0',
          isMalicious: true,
          openedAt: ago(500),
          resolvedAt: o.resolved === false ? null : ago(450),
          acknowledgedAt: o.at ?? null,
          acknowledgedById: o.by ?? null,
        },
      });
    const period = async (
      f: { id: string; projectId: string },
      o: { by?: string | null; at?: Date | null; openedAt?: Date } = {}
    ) =>
      db.projectFindingPeriod.create({
        data: {
          findingId: f.id,
          projectId: f.projectId,
          isMalicious: true,
          openedAt: o.openedAt ?? ago(600),
          resolvedAt: ago(550),
          acknowledgedAt: o.at ?? null,
          acknowledgedById: o.by ?? null,
        },
      });
    const notice = async (o: { by?: string | null; at?: Date | null } = {}) => {
      const incident = await db.vendorIncident.create({
        data: {
          vendorId,
          sourceKind: 'vendor_official',
          sourceKey: `ar-${stamp}-${++seq}`,
          sourceUrl: 'https://example.com/a',
          title: 'Security incident',
          publishedAt: ago(500),
          confidence: 'confirmed',
        },
      });
      return db.teamIncidentNotice.create({
        data: {
          teamId,
          incidentId: incident.id,
          notifiedAt: ago(500),
          acknowledgedAt: o.at ?? null,
          acknowledgedById: o.by ?? null,
        },
      });
    };
    const run = (
      o: Partial<Parameters<typeof unlinkOldAcknowledgers>[1]> = {}
    ) => unlinkOldAcknowledgers(db, { now: NOW, ...o });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 8 });
      teamId = (
        await db.team.create({
          data: { name: `ar-${stamp}`, slug: `ar-${stamp}` },
        })
      ).id;
      vendorId = (
        await db.saasVendor.create({
          data: { slug: `ar-${stamp}`, displayName: 'ar' },
        })
      ).id;
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.teamIncidentNotice.deleteMany({ where: { teamId } });
      await db.vendorIncident.deleteMany({ where: { vendorId } });
      await db.saasVendor.delete({ where: { id: vendorId } });
      await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('keeps a row at the cutoff to the millisecond and unlinks one a millisecond older, in all three tables, and nothing else changes', async () => {
      const u = await user();
      const projectId = await project();
      const edge = new Date(CUTOFF.getTime());
      const old = new Date(CUTOFF.getTime() - 1);
      const fEdge = await finding(projectId, { by: u, at: edge });
      const fOld = await finding(projectId, { by: u, at: old });
      const pEdge = await period(fEdge, {
        by: u,
        at: edge,
        openedAt: ago(601),
      });
      const pOld = await period(fOld, { by: u, at: old, openedAt: ago(602) });
      const nEdge = await notice({ by: u, at: edge });
      const nOld = await notice({ by: u, at: old });
      const before = {
        fOld: await db.projectFinding.findUniqueOrThrow({
          where: { id: fOld.id },
        }),
        pOld: await db.projectFindingPeriod.findUniqueOrThrow({
          where: { id: pOld.id },
        }),
        nOld: await db.teamIncidentNotice.findUniqueOrThrow({
          where: { id: nOld.id },
        }),
      };

      const result = await run();

      expect(result.tables.project_findings.updated).toBeGreaterThanOrEqual(1);
      expect(
        result.tables.project_finding_periods.updated
      ).toBeGreaterThanOrEqual(1);
      expect(
        result.tables.team_incident_notices.updated
      ).toBeGreaterThanOrEqual(1);
      // at the cutoff: kept
      expect(
        (await db.projectFinding.findUniqueOrThrow({ where: { id: fEdge.id } }))
          .acknowledgedById
      ).toBe(u);
      expect(
        (
          await db.projectFindingPeriod.findUniqueOrThrow({
            where: { id: pEdge.id },
          })
        ).acknowledgedById
      ).toBe(u);
      expect(
        (
          await db.teamIncidentNotice.findUniqueOrThrow({
            where: { id: nEdge.id },
          })
        ).acknowledgedById
      ).toBe(u);
      // 1 ms before: unlinked, every other column as it was (acknowledgedAt included)
      expect(
        await db.projectFinding.findUniqueOrThrow({ where: { id: fOld.id } })
      ).toEqual({
        ...before.fOld,
        acknowledgedById: null,
      });
      expect(
        await db.projectFindingPeriod.findUniqueOrThrow({
          where: { id: pOld.id },
        })
      ).toEqual({
        ...before.pOld,
        acknowledgedById: null,
      });
      expect(
        await db.teamIncidentNotice.findUniqueOrThrow({
          where: { id: nOld.id },
        })
      ).toEqual({
        ...before.nOld,
        acknowledgedById: null,
      });
    });

    it('leaves a row that nobody confirmed, a row without a person, and a recent confirmation', async () => {
      const u = await user();
      const projectId = await project();
      const none = await finding(projectId);
      const gone = await finding(projectId, { by: null, at: ago(900) });
      const recent = await finding(projectId, { by: u, at: ago(10) });
      await run();
      expect(
        await db.projectFinding.findUniqueOrThrow({ where: { id: none.id } })
      ).toEqual(none);
      expect(
        await db.projectFinding.findUniqueOrThrow({ where: { id: gone.id } })
      ).toEqual(gone);
      expect(
        await db.projectFinding.findUniqueOrThrow({ where: { id: recent.id } })
      ).toEqual(recent);
    });

    it('follows AUDIT_LOG_SECURITY_RETENTION_DAYS', async () => {
      const u = await user();
      const projectId = await project();
      const at380 = await finding(projectId, { by: u, at: ago(380) });
      const at420 = await finding(projectId, { by: u, at: ago(420) });
      process.env['AUDIT_LOG_SECURITY_RETENTION_DAYS'] = '400';
      try {
        await run();
      } finally {
        delete process.env['AUDIT_LOG_SECURITY_RETENTION_DAYS'];
      }
      expect(
        (await db.projectFinding.findUniqueOrThrow({ where: { id: at380.id } }))
          .acknowledgedById
      ).toBe(u);
      expect(
        (await db.projectFinding.findUniqueOrThrow({ where: { id: at420.id } }))
          .acknowledgedById
      ).toBeNull();
    });

    it('a period copied after the link was removed has no person either', async () => {
      const u = await user();
      const projectId = await project();
      const f = await finding(projectId, { by: u, at: ago(400) });
      await run();
      expect(
        await db.$transaction(tx => reopenFindings(tx, projectId, [f], NOW))
      ).toBe(1);
      const periods = await db.projectFindingPeriod.findMany({
        where: { findingId: f.id },
      });
      expect(periods).toHaveLength(1);
      expect(periods[0]).toMatchObject({
        acknowledgedById: null,
        acknowledgedAt: f.acknowledgedAt,
      });
    });

    it('skips a row another transaction holds (it does not wait) and takes it in the next run, also when the old person was copied meanwhile', async () => {
      const u = await user();
      const projectId = await project();
      const locked = await finding(projectId, { by: u, at: ago(400) });
      const free = await finding(projectId, { by: u, at: ago(401) });
      let release!: () => void;
      const held = new Promise<void>(r => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>(r => (entered = r));
      // The reopen locks the finding and copies its old person into a period, and does not commit yet
      const holder = db.$transaction(
        async tx => {
          await reopenFindings(tx, projectId, [locked], NOW);
          entered();
          await held;
        },
        { timeout: 30_000 }
      );
      await inside;
      const started = Date.now();
      await run();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(
        (await db.projectFinding.findUniqueOrThrow({ where: { id: free.id } }))
          .acknowledgedById
      ).toBeNull();
      release();
      await holder;
      // the reopened finding has no person, and its new period carries the old one
      const [copied] = await db.projectFindingPeriod.findMany({
        where: { findingId: locked.id },
      });
      expect(copied!.acknowledgedById).toBe(u);
      await run();
      expect(
        (
          await db.projectFindingPeriod.findMany({
            where: { findingId: locked.id },
          })
        )[0]
      ).toMatchObject({
        acknowledgedById: null,
        acknowledgedAt: locked.acknowledgedAt,
      });
    });

    it('a row that is only locked (not changed) is left in this run and unlinked in the next', async () => {
      const u = await user();
      const projectId = await project();
      const locked = await finding(projectId, { by: u, at: ago(500) });
      const free = await notice({ by: u, at: ago(500) });
      let release!: () => void;
      const held = new Promise<void>(r => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>(r => (entered = r));
      const holder = db.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM project_findings WHERE id = ${locked.id} FOR UPDATE`;
          entered();
          await held;
        },
        { timeout: 30_000 }
      );
      await inside;
      await run();
      expect(
        (
          await db.projectFinding.findUniqueOrThrow({
            where: { id: locked.id },
          })
        ).acknowledgedById
      ).toBe(u);
      expect(
        (
          await db.teamIncidentNotice.findUniqueOrThrow({
            where: { id: free.id },
          })
        ).acknowledgedById
      ).toBeNull();
      release();
      await holder;
      await run();
      expect(
        (
          await db.projectFinding.findUniqueOrThrow({
            where: { id: locked.id },
          })
        ).acknowledgedById
      ).toBeNull();
    });

    it('stops at its batch limit and reports it, and the next run continues', async () => {
      const u = await user();
      const projectId = await project();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++)
        ids.push((await finding(projectId, { by: u, at: ago(700 + i) })).id);
      const first = await run({ batchSize: 2, maxBatches: 2 });
      expect(first.tables.project_findings).toEqual({
        updated: 4,
        truncated: true,
      });
      expect(
        await db.projectFinding.count({
          where: { id: { in: ids }, acknowledgedById: u },
        })
      ).toBe(1);
      const second = await run({ batchSize: 2, maxBatches: 2 });
      expect(second.tables.project_findings).toEqual({
        updated: 1,
        truncated: false,
      });
      expect(
        await db.projectFinding.count({
          where: { id: { in: ids }, acknowledgedById: u },
        })
      ).toBe(0);
    });

    describe('the job', () => {
      it('with the switch off a job left in the queue does nothing', async () => {
        vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', '');
        const u = await user();
        const f = await finding(await project(), {
          by: u,
          at: new Date(Date.now() - 800 * DAY),
        });
        const { processAcknowledgerRetentionJob } =
          await import('@/app/workers/acknowledger-retention-worker');
        await expect(processAcknowledgerRetentionJob()).resolves.toBeNull();
        expect(
          (await db.projectFinding.findUniqueOrThrow({ where: { id: f.id } }))
            .acknowledgedById
        ).toBe(u);
      });

      it('with the switch on it unlinks through the batch client', async () => {
        vi.stubEnv('AUDIT_LOG_RETENTION_ENABLED', 'true');
        const u = await user();
        const f = await finding(await project(), {
          by: u,
          at: new Date(Date.now() - 800 * DAY),
        });
        const { processAcknowledgerRetentionJob } =
          await import('@/app/workers/acknowledger-retention-worker');
        await expect(processAcknowledgerRetentionJob()).resolves.not.toBeNull();
        expect(
          (await db.projectFinding.findUniqueOrThrow({ where: { id: f.id } }))
            .acknowledgedById
        ).toBeNull();
        const { getBatchPrisma } = await import('@/app/lib/prisma-batch');
        await getBatchPrisma().$disconnect();
      });
    });
  }
);

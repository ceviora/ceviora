// @vitest-environment node
/**
 * The writer of `project_finding_periods` (`reopenFindings`, ADR-0023 section 5) against a real PostgreSQL: which
 * periods are copied when a finding opens again, from which row, the cap of ten per finding, and the paths that must
 * not write the table (R1, a check without a return).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-periods-write.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  PERIOD_MIN_RESOLVED_MS,
  R1_READ_TIMEOUT_MS,
  RESOLVE_VANISHED_BATCH,
  reopenFindings,
  resolveVanishedFindings,
} from '@/app/lib/supply-chain/findings';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { rematchRun } from '@/app/lib/supply-chain/rematch';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const MINUTE = 60_000;
// the documented cap, written out so that changing the constant fails here
const CAP = 10;
// Far from the other files: a re-match reads every advisory synced since its run
const NOW = new Date('2098-05-06T07:08:09Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe.skipIf(!url)('project_finding_periods is written on reopen', () => {
  let db: PrismaClient;
  let teamId: string;
  const stamp = Date.now();
  let seq = 0;
  const advisoryIds: string[] = [];
  const userIds: string[] = [];

  const advisory = async (
    malicious = false,
    pkg?: string,
    version?: string
  ) => {
    const id = `GHSA-pw-${stamp}-${++seq}`;
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: malicious,
        aliases: [],
        raw: {},
        versions:
          pkg && version
            ? { create: [{ ecosystem: 'npm', name: pkg, version }] }
            : undefined,
      },
    });
    return id;
  };
  const project = async () => {
    const n = `pw-${stamp}-${++seq}`;
    const p = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
    });
    const t = generateProjectToken();
    const token = await db.projectToken.create({
      data: {
        projectId: p.id,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(NOW.getTime() + 86_400_000),
      },
    });
    return { projectId: p.id, tokenId: token.id };
  };
  const user = async () => {
    const u = await db.user.create({
      data: {
        email: `pw-${stamp}-${++seq}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(u.id);
    return u.id;
  };

  interface Seed {
    resolvedAgo?: number;
    openedAt?: Date;
    acknowledgedById?: string | null;
    acknowledged?: boolean;
    malicious?: boolean;
    version?: string;
    pkg?: string;
  }
  /** A resolved finding of a new advisory. */
  const resolved = async (projectId: string, o: Seed = {}) => {
    const advisoryId = await advisory(o.malicious ?? false);
    const resolvedAt = ago(o.resolvedAgo ?? 30 * 86_400_000);
    return db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: o.pkg ?? 'left-pad',
        version: o.version ?? '1.0.0',
        isMalicious: o.malicious ?? false,
        openedAt: o.openedAt ?? ago(40 * 86_400_000),
        resolvedAt,
        acknowledgedAt:
          o.acknowledged || o.acknowledgedById
            ? new Date(resolvedAt.getTime() - MINUTE)
            : null,
        acknowledgedById: o.acknowledgedById ?? null,
      },
    });
  };
  const keyOf = (f: {
    advisoryId: string;
    ecosystem: string;
    name: string;
    version: string;
  }) => ({
    advisoryId: f.advisoryId,
    ecosystem: f.ecosystem,
    name: f.name,
    version: f.version,
  });
  const reopen = (
    projectId: string,
    findings: Parameters<typeof keyOf>[0][],
    now = NOW
  ) =>
    db.$transaction(tx =>
      reopenFindings(tx, projectId, findings.map(keyOf), now)
    );
  const periods = (findingId: string) =>
    db.projectFindingPeriod.findMany({
      where: { findingId },
      orderBy: { openedAt: 'asc' },
    });
  const periodCount = (projectId: string) =>
    db.projectFindingPeriod.count({ where: { projectId } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    teamId = (
      await db.team.create({
        data: { name: `pw-${stamp}`, slug: `pw-${stamp}` },
      })
    ).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  describe('which periods are copied', () => {
    it('copies a confirmed period even after one minute, from the row as it was', async () => {
      const { projectId } = await project();
      const u = await user();
      const f = await resolved(projectId, {
        resolvedAgo: MINUTE,
        acknowledgedById: u,
        malicious: true,
      });
      expect(await reopen(projectId, [f])).toBe(1);
      const [p] = await periods(f.id);
      expect(p).toMatchObject({
        findingId: f.id,
        projectId,
        isMalicious: true,
        acknowledgedById: u,
      });
      expect(p!.openedAt).toEqual(f.openedAt);
      expect(p!.resolvedAt).toEqual(f.resolvedAt);
      expect(p!.acknowledgedAt).toEqual(f.acknowledgedAt);
      expect(p!.id).toMatch(/^[0-9a-f-]{36}$/);
      // the finding itself is open again with the new openedAt and no acknowledgement
      const after = await db.projectFinding.findUniqueOrThrow({
        where: { id: f.id },
      });
      expect(after).toMatchObject({
        resolvedAt: null,
        acknowledgedAt: null,
        acknowledgedById: null,
      });
      expect(after.openedAt).toEqual(NOW);
    });

    it('copies a confirmed period whose person is already gone (acknowledgedById NULL)', async () => {
      const { projectId } = await project();
      // one minute: only the confirmation keeps it, not the 24 hours
      const f = await resolved(projectId, {
        acknowledged: true,
        resolvedAgo: MINUTE,
      });
      await reopen(projectId, [f]);
      const [p] = await periods(f.id);
      expect(p!.acknowledgedAt).not.toBeNull();
      expect(p!.acknowledgedById).toBeNull();
    });

    it('waits for a removal of the person that is not committed yet, and copies what it left', async () => {
      const { projectId } = await project();
      const u = await user();
      const f = await resolved(projectId, { acknowledgedById: u });
      let removed!: () => void;
      let commit!: () => void;
      const isRemoved = new Promise<void>(r => (removed = r));
      const mayCommit = new Promise<void>(r => (commit = r));
      const removal = db.$transaction(
        async tx => {
          await tx.projectFinding.update({
            where: { id: f.id },
            data: { acknowledgedById: null },
          });
          removed();
          await mayCommit;
        },
        { timeout: 20_000 }
      );
      await isRemoved;
      const reopening = reopen(projectId, [f]);
      // it is waiting for the row, not done with the old value
      const first = await Promise.race([
        reopening.then(() => 'reopened'),
        new Promise(r => setTimeout(() => r('waiting'), 400)),
      ]);
      commit();
      await removal;
      expect(first).toBe('waiting');
      expect(await reopening).toBe(1);
      const [p] = await periods(f.id);
      expect(p!.acknowledgedById).toBeNull();
      expect(p!.acknowledgedAt).toEqual(f.acknowledgedAt);
    }, 30_000);

    it('does not copy an unconfirmed period resolved for 23 hours 59 minutes, and copies one resolved for exactly 24 hours', async () => {
      const { projectId } = await project();
      const short = await resolved(projectId, {
        resolvedAgo: PERIOD_MIN_RESOLVED_MS - MINUTE,
      });
      const exact = await resolved(projectId, {
        resolvedAgo: PERIOD_MIN_RESOLVED_MS,
      });
      // the count of what was reopened does not depend on the copy
      expect(await reopen(projectId, [short, exact])).toBe(2);
      expect(await periods(short.id)).toHaveLength(0);
      expect(await periods(exact.id)).toHaveLength(1);
    });

    it('does not touch an open finding, and copies nothing for it', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      await db.projectFinding.update({
        where: { id: f.id },
        data: { resolvedAt: null },
      });
      expect(await reopen(projectId, [f])).toBe(0);
      expect(await periodCount(projectId)).toBe(0);
    });

    it('does not reopen or copy a finding of another project, though the key is the same', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      const other = await project();
      // the same key under another project is not this project's finding
      expect(await reopen(other.projectId, [f])).toBe(0);
      expect(await periodCount(projectId)).toBe(0);
    });

    it('reopens the same count with a key list that names a finding twice', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      expect(await reopen(projectId, [f, f])).toBe(1);
      expect(await periods(f.id)).toHaveLength(1);
    });

    it('leaves nothing behind when the transaction rolls back', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      await expect(
        db.$transaction(async tx => {
          await reopenFindings(tx, projectId, [keyOf(f)], NOW);
          throw new Error('rollback');
        })
      ).rejects.toThrow('rollback');
      expect(await periods(f.id)).toHaveLength(0);
      expect(
        (await db.projectFinding.findUniqueOrThrow({ where: { id: f.id } }))
          .resolvedAt
      ).not.toBeNull();
    });

    it('does not make a second row when the same opening is reopened again', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      await reopen(projectId, [f]);
      // the same state as before the first call (a retry of a rolled back caller)
      await db.projectFinding.update({
        where: { id: f.id },
        data: { resolvedAt: f.resolvedAt, openedAt: f.openedAt },
      });
      expect(
        await reopen(projectId, [f], new Date(NOW.getTime() + MINUTE))
      ).toBe(1);
      expect(await periods(f.id)).toHaveLength(1);
    });

    it('does not bring back the person after the link was removed: a later reopen copies NULL', async () => {
      const { projectId } = await project();
      const u = await user();
      const f = await resolved(projectId, { acknowledgedById: u });
      await db.user.delete({ where: { id: u } });
      userIds.splice(userIds.indexOf(u), 1);
      await reopen(projectId, [f]);
      const [p] = await periods(f.id);
      expect(p!.acknowledgedById).toBeNull();
      expect(p!.acknowledgedAt).not.toBeNull();
    });
  });

  describe('the cap of ten per finding', () => {
    const insertPeriods = async (
      findingId: string,
      projectId: string,
      count: number,
      o: { confirmedFirst?: boolean } = {}
    ) => {
      for (let i = 0; i < count; i++) {
        const confirmed = o.confirmedFirst && i === 0;
        await db.projectFindingPeriod.create({
          data: {
            findingId,
            projectId,
            isMalicious: false,
            openedAt: new Date(Date.UTC(2090, 0, 1 + i)),
            resolvedAt: new Date(Date.UTC(2090, 0, 1 + i, 12)),
            acknowledgedAt: confirmed ? new Date(Date.UTC(2090, 0, 2)) : null,
          },
        });
      }
    };

    it('keeps ten: the confirmed ones first, then the newest, so the 11th removes the oldest unconfirmed', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId);
      await insertPeriods(f.id, projectId, CAP, {
        confirmedFirst: true,
      });
      await reopen(projectId, [f]);
      const rows = await periods(f.id);
      expect(rows).toHaveLength(CAP);
      const opened = rows.map(r => r.openedAt.getTime());
      // the confirmed one (the oldest) stays; the oldest unconfirmed one (day 2) is the one that went
      expect(opened[0]).toBe(Date.UTC(2090, 0, 1));
      expect(opened).not.toContain(Date.UTC(2090, 0, 2));
      expect(opened).toContain(f.openedAt.getTime());
    });

    it('removes an older unconfirmed period before a newer confirmed one is lost, with only confirmed ones', async () => {
      const { projectId } = await project();
      const f = await resolved(projectId, { acknowledged: true });
      for (let i = 0; i < CAP; i++)
        await db.projectFindingPeriod.create({
          data: {
            findingId: f.id,
            projectId,
            isMalicious: false,
            openedAt: new Date(Date.UTC(2090, 0, 1 + i)),
            resolvedAt: new Date(Date.UTC(2090, 0, 1 + i, 12)),
            acknowledgedAt: new Date(Date.UTC(2090, 0, 1 + i, 6)),
          },
        });
      await reopen(projectId, [f]);
      const rows = await periods(f.id);
      expect(rows).toHaveLength(CAP);
      // all confirmed: the newest openedAt wins, so the oldest of the ten went
      expect(rows.map(r => r.openedAt.getTime())).not.toContain(
        Date.UTC(2090, 0, 1)
      );
      expect(rows.map(r => r.openedAt.getTime())).toContain(
        f.openedAt.getTime()
      );
    });

    it('does not remove the periods of a finding that was not reopened, or reopened without a copy', async () => {
      const { projectId } = await project();
      const bystander = await resolved(projectId);
      await insertPeriods(bystander.id, projectId, 15);
      const quiet = await resolved(projectId, { resolvedAgo: MINUTE });
      await insertPeriods(quiet.id, projectId, 12);
      const copying = await resolved(projectId, { acknowledged: true });
      await reopen(projectId, [copying, quiet]);
      expect(await periods(bystander.id)).toHaveLength(15);
      // `quiet` reopened (unconfirmed, one minute): nothing copied for it, so it is not trimmed either
      expect(await periods(quiet.id)).toHaveLength(12);
      expect(await periods(copying.id)).toHaveLength(1);
    });

    it('runs the delete only when a copy made more than the cap', async () => {
      const { projectId } = await project();
      const quiet = await resolved(projectId, { resolvedAgo: MINUTE });
      const copying = await resolved(projectId, { acknowledged: true });
      const full = await resolved(projectId, { acknowledged: true });
      await insertPeriods(quiet.id, projectId, CAP + 2);
      await insertPeriods(full.id, projectId, CAP);
      const runs = async (f: typeof quiet) => {
        let writes = 0;
        await db.$transaction(async tx => {
          const counting = new Proxy(tx, {
            get(target, prop, receiver) {
              const value = Reflect.get(target, prop, receiver) as unknown;
              if (prop !== '$executeRaw' || typeof value !== 'function')
                return value;
              return (...args: unknown[]) => {
                if (/DELETE/.test((args[0] as readonly string[]).join('')))
                  writes++;
                return (value as (...a: unknown[]) => unknown).apply(
                  target,
                  args
                );
              };
            },
          });
          await reopenFindings(counting, projectId, [keyOf(f)], NOW);
        });
        return writes;
      };
      expect(await runs(quiet)).toBe(0);
      expect(await runs(copying)).toBe(0);
      expect(await runs(full)).toBe(1);
      expect(await periods(full.id)).toHaveLength(CAP);
    });
  });

  describe('the paths that reopen', () => {
    it('a CI check that brings the version back copies the confirmed period', async () => {
      const { runCheck, flushSuspiciousNotifications } =
        await import('@/app/lib/supply-chain/check-service');
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting({ add: (async () => undefined) as never });
      const fx = await project();
      const pkg = `pw-pkg-${stamp}-${++seq}`;
      await advisory(true, pkg, '9.9.9');
      const body = {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        components: [
          {
            ecosystem: 'npm',
            name: pkg,
            version: '9.9.9',
            direct: true,
            dev: false,
          },
        ],
      } as never;
      const ctx = { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW };
      await runCheck(db, ctx, body);
      const finding = await db.projectFinding.findFirstOrThrow({
        where: { projectId: fx.projectId, name: pkg },
      });
      const u = await user();
      await db.projectFinding.update({
        where: { id: finding.id },
        data: {
          resolvedAt: ago(MINUTE),
          acknowledgedAt: ago(MINUTE),
          acknowledgedById: u,
        },
      });
      await runCheck(db, ctx, body);
      await flushSuspiciousNotifications();
      const rows = await periods(finding.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ acknowledgedById: u, isMalicious: true });
      expect(rows[0]!.openedAt).toEqual(finding.openedAt);
    });

    it('a re-match that brings the version back copies the unconfirmed period resolved for a day', async () => {
      const { runCheck, flushSuspiciousNotifications } =
        await import('@/app/lib/supply-chain/check-service');
      const fx = await project();
      const pkg = `pw-pkg-${stamp}-${++seq}`;
      await advisory(false, pkg, '1.2.3');
      const body = {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        components: [
          {
            ecosystem: 'npm',
            name: pkg,
            version: '1.2.3',
            direct: true,
            dev: false,
          },
        ],
      } as never;
      await runCheck(
        db,
        {
          projectId: fx.projectId,
          tokenId: fx.tokenId,
          now: ago(10 * 86_400_000),
        },
        body
      );
      await flushSuspiciousNotifications();
      const finding = await db.projectFinding.findFirstOrThrow({
        where: { projectId: fx.projectId, name: pkg },
      });
      await db.projectFinding.update({
        where: { id: finding.id },
        data: { resolvedAt: ago(2 * 86_400_000) },
      });
      const run = await db.osvSyncRun.create({
        data: {
          ecosystem: 'rematch-pw',
          status: 'succeeded',
          startedAt: NOW,
          finishedAt: new Date(NOW.getTime() + 1000),
        },
      });
      try {
        const result = await rematchRun(db, run.id, { now: () => NOW });
        expect(result.reopened).toBeGreaterThanOrEqual(1);
        const rows = await periods(finding.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.acknowledgedAt).toBeNull();
        expect(rows[0]!.resolvedAt).toEqual(ago(2 * 86_400_000));
      } finally {
        await db.osvSyncRun.delete({ where: { id: run.id } });
      }
    });

    it('a check that brings nothing back writes no period, and R1 closing 10,000 findings writes none either', async () => {
      const { projectId } = await project();
      const advisoryId = await advisory();
      await db.$executeRaw`
        INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "isMalicious",
                                      "firstSeenAt", "openedAt")
        SELECT gen_random_uuid()::text, ${projectId}, ${advisoryId}, 'npm', 'r1-pkg', '1.0.' || g, false,
               ${NOW}::timestamp, ${NOW}::timestamp
        FROM generate_series(1, 10000) AS g`;
      const closed = await db.$transaction(
        tx =>
          resolveVanishedFindings(
            tx,
            [projectId],
            NOW,
            RESOLVE_VANISHED_BATCH,
            R1_READ_TIMEOUT_MS
          ),
        { timeout: 120_000 }
      );
      expect(closed).toBe(10_000);
      expect(await periodCount(projectId)).toBe(0);
      // nothing resolved came back: reopening an empty list or only-open rows writes nothing
      expect(await reopen(projectId, [])).toBe(0);
      expect(await periodCount(projectId)).toBe(0);
    });
  });
});

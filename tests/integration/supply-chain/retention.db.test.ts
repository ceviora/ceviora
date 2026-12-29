// @vitest-environment node
/**
 * DB-1 (ADR-0023): the retention job against a real PostgreSQL. Rows are seeded with explicit dates relative to a fixed
 * `now`; the job is given the same `now`.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/retention.db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { EmailService } from '@/app/lib/services/email';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import {
  PR_REF_SQL_PATTERN,
  PR_REF_SQL_PREFIX,
  runRetention,
  SNAPSHOT_RETENTION_MS,
} from '@/app/lib/supply-chain/retention';
import { isPullRequestRef } from '@/app/lib/supply-chain/suspicious';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-12T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ECO = 'retention-test';

describe.skipIf(!url)('supply-chain retention (DB-1)', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  let flush: () => Promise<void>;
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;

  const newProject = async () => {
    counter += 1;
    const project = await db.supplyChainProject.create({
      data: {
        teamId,
        name: `r${counter}`,
        slug: `r${counter}-${stamp}`,
      },
    });
    const t = generateProjectToken();
    const token = await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(NOW.getTime() + DAY),
      },
    });
    return { projectId: project.id, tokenId: token.id };
  };
  type Fx = Awaited<ReturnType<typeof newProject>>;

  const names = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${prefix}-${i}`);

  const seedSet = (fx: Fx, packages: string[], createdAt: Date) =>
    db.componentSet.create({
      data: {
        projectId: fx.projectId,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: packages.length,
        createdAt,
        components: {
          createMany: {
            data: packages.map(name => ({
              ecosystem: 'npm',
              name,
              version: '1.0.0',
            })),
          },
        },
      },
    });

  /** A set with one snapshot of `ref` (and, with `head`, the head of the ref pointing to it). */
  const seed = async (
    fx: Fx,
    ref: string,
    opts: {
      createdAt: Date;
      packages?: string[];
      head?: Date;
      setCreatedAt?: Date;
    }
  ) => {
    const set = await seedSet(
      fx,
      opts.packages ?? names(`${ref.replace(/\W/g, '')}`, 2),
      opts.setCreatedAt ?? opts.createdAt
    );
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId: fx.projectId,
        componentSetId: set.id,
        ref,
        lockfileKind: 'pnpm-lock',
        createdAt: opts.createdAt,
      },
    });
    if (opts.head)
      await db.projectRefHead.create({
        data: {
          projectId: fx.projectId,
          ref,
          snapshotId: snapshot.id,
          lastSeenAt: opts.head,
        },
      });
    return { set, snapshot };
  };

  const heads = async (fx: Fx) =>
    (
      await db.projectRefHead.findMany({
        where: { projectId: fx.projectId },
        select: { ref: true },
      })
    )
      .map(h => h.ref)
      .sort();
  const snapshotIds = async (fx: Fx) =>
    (
      await db.dependencySnapshot.findMany({
        where: { projectId: fx.projectId },
        select: { id: true },
      })
    ).map(s => s.id);
  const setIds = async (fx: Fx) =>
    (
      await db.componentSet.findMany({
        where: { projectId: fx.projectId },
        select: { id: true },
      })
    ).map(s => s.id);
  const counterValue = async (kind: string) =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_supply_chain_retention_deleted_total')!
        .get()
    ).values.find(v => v.labels['kind'] === kind)?.value ?? 0;

  const failedCounter = async (kind: string) =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_supply_chain_retention_failed_total')!
        .get()
    ).values.find(v => v.labels['kind'] === kind)?.value ?? 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `ret-${stamp}`, slug: `ret-${stamp}` },
      })
    ).id;
    ({ runCheck, flushSuspiciousNotifications: flush } =
      await import('@/app/lib/supply-chain/check-service'));
    // A detection hands its notification to the queue: no Redis here, and nothing is delivered
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  beforeEach(() => {
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
  });
  afterEach(async () => {
    sendEmail.mockRestore();
    await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    if (db) {
      await flush();
      await db.auditLog.deleteMany({
        where: { action: 'supply_chain.submission.suspicious' },
      });
      await db.team.delete({ where: { id: teamId } });
      await db.osvAdvisory.deleteMany({ where: { id: `RET-${stamp}` } });
      await db.$disconnect();
    }
  });

  it('deletes the heads of old pull-request refs after 7 days and keeps newer ones', async () => {
    const fx = await newProject();
    await seed(fx, '12/merge', { createdAt: ago(8), head: ago(8) });
    await seed(fx, '13/head', { createdAt: ago(6), head: ago(6) });
    await seed(fx, 'refs/pull/14/merge', { createdAt: ago(9), head: ago(9) });
    await seed(fx, 'feature-12/merge', { createdAt: ago(9), head: ago(9) }); // not a pull-request ref
    await seed(fx, 'main', { createdAt: ago(1), head: ago(1) });
    const before = await counterValue('ref_heads');

    const result = await runRetention(db, { now: NOW });

    // `feature-12/merge` is a 9-day-old non-PR ref: it is under the 30-day rule, so it stays
    expect(await heads(fx)).toEqual(['13/head', 'feature-12/merge', 'main']);
    expect(result.deleted.ref_heads).toBeGreaterThanOrEqual(2);
    expect(await counterValue('ref_heads')).toBe(
      before + result.deleted.ref_heads
    );
  });

  it('drops other refs after 30 days but always leaves the newest non-PR head of a project', async () => {
    const stale = await newProject();
    await seed(stale, 'release/1', { createdAt: ago(80), head: ago(80) });
    await seed(stale, 'main', { createdAt: ago(60), head: ago(60) }); // the newest non-PR head: stays
    await seed(stale, 'release/0', { createdAt: ago(90), head: ago(90) });
    await seed(stale, '7/merge', { createdAt: ago(10), head: ago(10) }); // newer, but a PR ref: no protection
    const live = await newProject();
    await seed(live, 'main', { createdAt: ago(2), head: ago(2) });
    await seed(live, 'old-branch', { createdAt: ago(31), head: ago(31) });

    await runRetention(db, { now: NOW });

    expect(await heads(stale)).toEqual(['main']);
    expect(await heads(live)).toEqual(['main']);
  });

  it('thins out old pull-request refs (the 200-ref limit) but a project with only those keeps its newest head (SEC-1)', async () => {
    const fx = await newProject();
    for (let i = 0; i < 5; i++)
      await seed(fx, `${100 + i}/merge`, { createdAt: ago(20), head: ago(20) });

    await runRetention(db, { now: NOW });

    // Same lastSeenAt: the one with the greatest ref is the newest
    expect(await heads(fx)).toEqual(['104/merge']);

    // The next submission names a ref the project has never had: it is flagged, not taken for a first submission
    await runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        components: [
          {
            ecosystem: 'npm',
            name: 'left-pad',
            version: '1.0.0',
            direct: true,
            dev: false,
          },
        ],
      } as never
    );
    await flush();
    const audits = await db.auditLog.findMany({
      where: {
        action: 'supply_chain.submission.suspicious',
        resourceId: fx.projectId,
      },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ kind: 'new-ref', ref: 'main' });
  });

  it('judges pull-request refs in SQL the way suspicious.ts does', async () => {
    const refs = [
      '12/merge',
      '12/head',
      'refs/pull/12/merge',
      'refs/pull/x',
      'main',
      'feature/12/merge',
      '12/merge/x',
      'x12/merge',
      '/merge',
      '1a/head',
    ];
    const rows = await db.$queryRaw<Array<{ ref: string; pr: boolean }>>`
      SELECT r AS ref, (r ~ ${PR_REF_SQL_PATTERN} OR starts_with(r, ${PR_REF_SQL_PREFIX})) AS pr
      FROM unnest(${refs}::text[]) AS r`;
    for (const row of rows)
      expect([row.ref, row.pr]).toEqual([row.ref, isPullRequestRef(row.ref)]);
  });

  it('keeps snapshots that a head points to, snapshots inside the retention, and the newest old snapshot of a ref that has a head', async () => {
    // A project that has been quiet: its only non-PR head is the newest one, so it stays with its (old) snapshot
    const quiet = await newProject();
    const headed = await seed(quiet, 'main', {
      createdAt: ago(100),
      head: ago(100),
    });
    const older1 = await seed(quiet, 'main', { createdAt: ago(200) });
    const older2 = await seed(quiet, 'main', { createdAt: ago(150) });
    const fx = await newProject();
    // a ref that has a head with a recent snapshot: the old snapshots before it
    const recentHead = await seed(fx, 'dev', {
      createdAt: ago(1),
      head: ago(1),
    });
    const devOld1 = await seed(fx, 'dev', { createdAt: ago(70) });
    const devOld2 = await seed(fx, 'dev', { createdAt: ago(50) }); // newest below the cutoff: kept (baseline)
    const inWindow = await seed(fx, 'dev', { createdAt: ago(3) });
    const inRetention = await seed(fx, 'dev', { createdAt: ago(20) });
    // a ref without a head: everything old goes, in-retention stays
    const noHead1 = await seed(fx, 'gone', { createdAt: ago(60) });
    const noHead2 = await seed(fx, 'gone', { createdAt: ago(45) });
    const noHead3 = await seed(fx, 'gone', { createdAt: ago(5) });

    await runRetention(db, { now: NOW });

    expect(await snapshotIds(quiet)).toEqual([headed.snapshot.id]);
    expect(await heads(quiet)).toEqual(['main']);
    for (const x of [older1, older2])
      expect(await snapshotIds(quiet)).not.toContain(x.snapshot.id);
    const remaining = await snapshotIds(fx);
    const kept = [recentHead, devOld2, inWindow, inRetention, noHead3].map(
      x => x.snapshot.id
    );
    const dropped = [devOld1, noHead1, noHead2].map(x => x.snapshot.id);
    expect(remaining.sort()).toEqual(kept.sort());
    for (const id of dropped) expect(remaining).not.toContain(id);
    expect(await heads(fx)).toEqual(['dev']);
    expect(SNAPSHOT_RETENTION_MS).toBeGreaterThanOrEqual(8 * DAY);
  });

  it('keeps what the detection of suspicious submissions reads: it gives the same answer after the job', async () => {
    const fx = await newProject();
    const a = names('a', 40);
    const h = names('h', 40);
    // The ref's history: a big set 60 days ago (goes), the set of 45 days ago (the head from before the window), and
    // the current head
    await seed(fx, 'main', { createdAt: ago(60), packages: names('x', 40) });
    const baseline = await seed(fx, 'main', {
      createdAt: ago(45),
      packages: a,
    });
    const current = await seed(fx, 'main', {
      createdAt: ago(1),
      packages: h,
      head: ago(1),
    });

    await runRetention(db, { now: NOW });
    expect(await snapshotIds(fx)).toContain(baseline.snapshot.id);
    expect(await setIds(fx)).toContain(baseline.set.id);

    // The same packages as the head: nothing in common with the baseline of 45 days ago (a drop of 100%)
    await runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        components: h.map(name => ({
          ecosystem: 'npm',
          name,
          version: '1.0.0',
          direct: true,
          dev: false,
        })),
      } as never
    );
    await flush();

    const audits = await db.auditLog.findMany({
      where: {
        action: 'supply_chain.submission.suspicious',
        resourceId: fx.projectId,
      },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({
      kind: 'components-dropped',
      previousCount: 40,
      missingCount: 40,
    });
    expect(await snapshotIds(fx)).toContain(current.snapshot.id);
  });

  it('deletes only the sets that no snapshot uses, with their components', async () => {
    const fx = await newProject();
    const used = await seed(fx, 'main', { createdAt: ago(1), head: ago(1) });
    const orphan = await seedSet(fx, names('o', 3), ago(40));
    const fresh = await seedSet(fx, names('f', 3), ago(0)); // younger than the grace period
    // a snapshot of 40 days with no head: both the snapshot and (next phase) its set go, in one run
    const chained = await seed(fx, 'old/merge', { createdAt: ago(40) });

    const result = await runRetention(db, { now: NOW });

    expect((await setIds(fx)).sort()).toEqual([used.set.id, fresh.id].sort());
    expect(
      await db.setComponent.count({
        where: { componentSetId: { in: [orphan.id, chained.set.id] } },
      })
    ).toBe(0);
    expect(
      await db.setComponent.count({ where: { componentSetId: used.set.id } })
    ).toBe(2);
    expect(result.deleted.component_sets).toBeGreaterThanOrEqual(2);
  });

  it('leaves the data of other projects, and every finding, alone', async () => {
    const target = await newProject();
    const other = await newProject();
    const kept = await seed(target, 'main', {
      createdAt: ago(1),
      head: ago(1),
    });
    await seed(target, '1/merge', { createdAt: ago(40), head: ago(40) });
    const otherData = await seed(other, 'main', {
      createdAt: ago(2),
      head: ago(2),
    });
    const advisory = await db.osvAdvisory.create({
      data: { id: `RET-${stamp}`, modified: NOW, raw: {} },
    });
    for (const fx of [target, other])
      await db.projectFinding.create({
        data: {
          projectId: fx.projectId,
          advisoryId: advisory.id,
          ecosystem: 'npm',
          name: 'left-pad',
          version: '1.0.0',
          firstSeenAt: ago(400),
        },
      });

    await runRetention(db, { now: NOW });

    expect(await heads(target)).toEqual(['main']);
    expect(await snapshotIds(target)).toEqual([kept.snapshot.id]);
    expect(await setIds(target)).toEqual([kept.set.id]);
    expect(await heads(other)).toEqual(['main']);
    expect(await snapshotIds(other)).toEqual([otherData.snapshot.id]);
    expect(await setIds(other)).toEqual([otherData.set.id]);
    expect(
      await db.projectFinding.count({
        where: { projectId: { in: [target.projectId, other.projectId] } },
      })
    ).toBe(2);
  });

  it('prunes sync runs after 90 days, but never a running one or the latest successful run of an ecosystem', async () => {
    const run = (status: string, days: number, finished = true) =>
      db.osvSyncRun.create({
        data: {
          ecosystem: ECO,
          status,
          startedAt: ago(days),
          finishedAt: finished ? ago(days) : null,
          rematchedAt: ago(days), // re-matched runs: the re-match gate is tested in rematch.db.test.ts
        },
      });
    const oldFailed = await run('failed', 120);
    const oldPartial = await run('partial', 100);
    const oldSucceeded = await run('succeeded', 95);
    const latestSucceeded = await run('succeeded', 91); // the newest success: stays however old
    const recentFailed = await run('failed', 89);
    const running = await run('running', 300, false);

    const result = await runRetention(db, { now: NOW });

    const left = (
      await db.osvSyncRun.findMany({
        where: { ecosystem: ECO },
        select: { id: true },
      })
    ).map(r => r.id);
    expect(left.sort()).toEqual(
      [latestSucceeded.id, recentFailed.id, running.id].sort()
    );
    for (const gone of [oldFailed, oldPartial, oldSucceeded])
      expect(left).not.toContain(gone.id);
    expect(result.deleted.osv_sync_runs).toBeGreaterThanOrEqual(3);
  });

  it('works in bounded batches: at most maxBatches batches per phase, then continues next run', async () => {
    const fx = await newProject();
    for (let i = 0; i < 10; i++)
      await seed(fx, `${500 + i}/merge`, {
        createdAt: new Date(Date.UTC(2000, 0, 1 + i)),
        head: new Date(Date.UTC(2000, 0, 1 + i)),
      });

    const first = await runRetention(db, {
      now: NOW,
      batchSize: 3,
      maxBatches: 2,
    });
    expect(first.truncated).toContain('ref_heads');
    expect(first.deleted.ref_heads).toBe(6);
    expect((await heads(fx)).length).toBe(4);

    await runRetention(db, { now: NOW, batchSize: 3, maxBatches: 10 });
    expect(await heads(fx)).toEqual(['509/merge']);
  });

  it('does not run a phase while another run holds its lock, and runs it afterwards (no double processing)', async () => {
    const fx = await newProject();
    for (let i = 0; i < 6; i++)
      await seed(fx, `${700 + i}/merge`, { createdAt: ago(20), head: ago(20) });
    const { LOCK_NAMESPACE } = await import('@/app/lib/supply-chain/retention');

    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let acquired!: () => void;
    const lockTaken = new Promise<void>(resolve => (acquired = resolve));
    const holder = db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext('ref_heads'))`;
      acquired();
      await held;
    });
    await lockTaken;

    const blocked = await runRetention(db, { now: NOW });
    expect(blocked.skipped).toEqual(['ref_heads']);
    expect((await heads(fx)).length).toBe(6);

    release();
    await holder;

    // Two runs at once: each head is deleted by exactly one of them
    const [a, b] = await Promise.all([
      runRetention(db, { now: NOW }),
      runRetention(db, { now: NOW }),
    ]);
    expect(await heads(fx)).toEqual(['705/merge']);
    expect(a.deleted.ref_heads + b.deleted.ref_heads).toBeGreaterThanOrEqual(5);
  });

  it('commits one batch at a time: an error in a later batch keeps what the earlier ones deleted (R2)', async () => {
    const fx = await newProject();
    for (let i = 0; i < 10; i++)
      await seed(fx, `${800 + i}/merge`, {
        createdAt: new Date(Date.UTC(2000, 0, 1 + i)),
        head: new Date(Date.UTC(2000, 0, 1 + i)),
      });
    // The third batch fails (a lost connection, a statement timeout). A head batch is two transactions: the phase one
    // (SELECT) and one per 50 projects (lock, DELETE, R1), so the third batch opens the fifth transaction
    let calls = 0;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction')
          return (...args: Parameters<PrismaClient['$transaction']>) => {
            calls += 1;
            if (calls === 5) throw new Error('boom');
            return (target.$transaction as (...a: unknown[]) => unknown)(
              ...args
            );
          };
        const value = (target as unknown as Record<string | symbol, unknown>)[
          prop
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const result = await runRetention(flaky, { now: NOW, batchSize: 3 });

    expect(result.failed).toEqual(['ref_heads']);
    expect(result.deleted.ref_heads).toBe(6);
    expect((await heads(fx)).length).toBe(4);
    // The other phases still ran
    expect(result.failed).not.toContain('snapshots');
  });

  it('fails the job when every phase fails', async () => {
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction')
          return () => Promise.reject(new Error('down'));
        const value = (target as unknown as Record<string | symbol, unknown>)[
          prop
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const failedBefore = await failedCounter('ref_heads');

    await expect(runRetention(broken, { now: NOW })).rejects.toThrow(
      'every phase failed'
    );
    expect(await failedCounter('ref_heads')).toBe(failedBefore + 1);
  });

  it('never deletes the snapshot a head points to, even when it is not the newest of its ref (R5)', async () => {
    const fx = await newProject();
    // The head points to the snapshot of 60 days ago; a newer one (50 days) exists, and the head is fresh
    const s1 = await seed(fx, 'main', { createdAt: ago(60) });
    const s2 = await seed(fx, 'main', { createdAt: ago(50) });
    await db.projectRefHead.create({
      data: {
        projectId: fx.projectId,
        ref: 'main',
        snapshotId: s1.snapshot.id,
        lastSeenAt: ago(1),
      },
    });

    await runRetention(db, { now: NOW });

    expect(await heads(fx)).toEqual(['main']);
    expect((await snapshotIds(fx)).sort()).toEqual(
      [s1.snapshot.id, s2.snapshot.id].sort() // s2 is the newest below the cutoff: kept as the baseline
    );
    expect(await setIds(fx)).toContain(s1.set.id);
  });

  it('keeps the head-referenced snapshot when it is the oldest of three (the delete would cascade to the head)', async () => {
    const fx = await newProject();
    const s1 = await seed(fx, 'main', { createdAt: ago(90) });
    await seed(fx, 'main', { createdAt: ago(70) });
    await seed(fx, 'main', { createdAt: ago(50) });
    await db.projectRefHead.create({
      data: {
        projectId: fx.projectId,
        ref: 'main',
        snapshotId: s1.snapshot.id,
        lastSeenAt: ago(1),
      },
    });

    await runRetention(db, { now: NOW });

    expect(await snapshotIds(fx)).toContain(s1.snapshot.id);
    expect(await heads(fx)).toEqual(['main']);
  });

  it('retries a submission whose set the job deleted between the lookup and the insert (R6a)', async () => {
    const { componentsDigest } =
      await import('@/app/lib/supply-chain/check-service');
    const fx = await newProject();
    const components = names('race', 3).map(name => ({
      ecosystem: 'npm',
      name,
      version: '1.0.0',
      direct: true,
      dev: false,
    }));
    // The set that the submission will find (same digest), unused, so the job may delete it
    const orphan = await db.componentSet.create({
      data: {
        projectId: fx.projectId,
        digest: componentsDigest(components),
        componentCount: 3,
        createdAt: ago(40),
      },
    });

    let hooked = false;
    const wrapTx = (tx: PrismaClient): PrismaClient =>
      new Proxy(tx, {
        get(target, prop) {
          const value = (target as unknown as Record<string | symbol, unknown>)[
            prop
          ];
          if (prop === 'dependencySnapshot')
            return {
              ...(value as object),
              create: async (args: unknown) => {
                if (!hooked) {
                  hooked = true;
                  // What the job does, on another connection, after the submission looked the set up
                  await db.componentSet.delete({ where: { id: orphan.id } });
                }
                return (
                  value as { create: (a: unknown) => Promise<unknown> }
                ).create(args);
              },
            };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    const racy = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction')
          return (fn: (tx: PrismaClient) => unknown, opts: unknown) =>
            (target.$transaction as (...a: unknown[]) => unknown)(
              (tx: PrismaClient) => fn(wrapTx(tx)),
              opts
            );
        const value = (target as unknown as Record<string | symbol, unknown>)[
          prop
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const response = await runCheck(
      racy,
      { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
      { ref: 'main', lockfileKind: 'pnpm-lock', components } as never
    );
    await flush();

    expect(hooked).toBe(true);
    expect(response).toHaveProperty('status');
    expect(await heads(fx)).toEqual(['main']);
    expect(await setIds(fx)).not.toContain(orphan.id);
    expect(await setIds(fx)).toHaveLength(1);
  });

  it('leaves a set alone while a submission that uses it is inserting its snapshot (R6b, SKIP LOCKED)', async () => {
    const fx = await newProject();
    const busy = await seedSet(fx, names('busy', 2), ago(40));
    const idle = await seedSet(fx, names('idle', 2), ago(40));

    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let inserted!: () => void;
    const insertDone = new Promise<void>(resolve => (inserted = resolve));
    const submission = db.$transaction(async tx => {
      await tx.dependencySnapshot.create({
        data: {
          projectId: fx.projectId,
          componentSetId: busy.id,
          ref: 'main',
          lockfileKind: 'pnpm-lock',
        },
      });
      inserted();
      await held; // the transaction of the submission is still open
    });
    await insertDone;

    const result = await runRetention(db, { now: NOW });
    expect(result.failed).toEqual([]);
    const during = await setIds(fx);
    release();
    await submission;

    expect(during).toContain(busy.id);
    expect(during).not.toContain(idle.id);
    expect(await setIds(fx)).toContain(busy.id);
    expect(await snapshotIds(fx)).toHaveLength(1);
  });

  it('stops at maxBatches in the snapshots, sets and runs phases too (R6c)', async () => {
    const fx = await newProject();
    const old = (i: number) => new Date(Date.UTC(2000, 0, 1 + i));
    // 10 snapshots of a ref that has no head, each with its own set
    for (let i = 0; i < 10; i++)
      await seed(fx, 'stale-ref', { createdAt: old(i) });
    // 10 sets without a snapshot
    for (let i = 0; i < 10; i++)
      await seedSet(fx, names(`s${i}`, 1), old(100 + i));
    for (let i = 0; i < 10; i++)
      await db.osvSyncRun.create({
        data: {
          ecosystem: ECO,
          status: 'failed',
          startedAt: old(i),
          finishedAt: old(i),
          rematchedAt: old(i),
        },
      });

    const first = await runRetention(db, {
      now: NOW,
      batchSize: 3,
      setBatchSize: 3,
      runBatchSize: 3,
      maxBatches: 2,
    });

    expect(first.truncated).toEqual(
      expect.arrayContaining(['snapshots', 'component_sets', 'osv_sync_runs'])
    );
    expect(await snapshotIds(fx)).toHaveLength(4);
    expect(await db.osvSyncRun.count({ where: { ecosystem: ECO } })).toBe(4);
    // The sets phase took the 6 oldest unused sets (those of the deleted snapshots)
    expect((await setIds(fx)).length).toBeLessThanOrEqual(14);

    await runRetention(db, { now: NOW, batchSize: 3, setBatchSize: 3 });
    expect(await snapshotIds(fx)).toEqual([]);
    expect(await setIds(fx)).toEqual([]);
  });

  it('keeps a sync run that a remaining snapshot refers to (SEC-3)', async () => {
    const fx = await newProject();
    const referenced = await db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status: 'failed',
        startedAt: ago(200),
        finishedAt: ago(200),
        rematchedAt: ago(200),
      },
    });
    const free = await db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status: 'failed',
        startedAt: ago(200),
        finishedAt: ago(200),
        rematchedAt: ago(200),
      },
    });
    const kept = await seed(fx, 'main', { createdAt: ago(1), head: ago(1) });
    await db.dependencySnapshot.update({
      where: { id: kept.snapshot.id },
      data: { osvSyncId: referenced.id },
    });

    await runRetention(db, { now: NOW });

    expect(
      await db.osvSyncRun.findUnique({ where: { id: referenced.id } })
    ).not.toBeNull();
    expect(
      await db.osvSyncRun.findUnique({ where: { id: free.id } })
    ).toBeNull();
    expect(
      (
        await db.dependencySnapshot.findUniqueOrThrow({
          where: { id: kept.snapshot.id },
        })
      ).osvSyncId
    ).toBe(referenced.id);
  });
});

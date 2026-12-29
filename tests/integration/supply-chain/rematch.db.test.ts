// @vitest-environment node
/**
 * Re-match and resolve of project findings (ADR-0023 section 5) against a real PostgreSQL. Dates are explicit and
 * relative to a fixed `NOW`, which is also injected into the code under test.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch.db.test.ts
 *   (set up the database as in osv-sync.db.test.ts; DATABASE_URL must point at the same database)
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
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { lockProject } from '@/app/lib/supply-chain/findings';
import { findRunsToRematch, rematchRun } from '@/app/lib/supply-chain/rematch';
import { sweepRematch } from '@/app/lib/supply-chain/rematch-queue';
import {
  HEAD_PROJECT_CHUNK,
  runRetention,
} from '@/app/lib/supply-chain/retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
// Far in the future on purpose: a re-match reads every advisory with syncedAt >= the run's startedAt in the whole
// database, and other tests of the same gate run store advisories with syncedAt = the real clock. A fixed NOW in the
// past made those count here once the real clock passed it (the gate-only failure of 2026-11-12/13).
const NOW = new Date('2099-11-12T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ECO = 'rematch-test';

describe.skipIf(!url)('supply-chain re-match and resolve', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  let flush: () => Promise<void>;
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async () => {
    const n = unique('p');
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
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

  /** A sync run; its advisories are the ones created with the same `at`. */
  const newRun = (
    at: Date,
    status = 'succeeded',
    extra: Record<string, unknown> = {}
  ) =>
    db.osvSyncRun.create({
      data: {
        ecosystem: ECO,
        status,
        startedAt: at,
        finishedAt: status === 'running' ? null : new Date(at.getTime() + 1000),
        ...extra,
      },
    });

  const newAdvisory = async (
    name: string,
    at: Date,
    opts: {
      fixed?: string;
      malicious?: boolean;
      withdrawn?: Date;
      versions?: string[];
    } = {}
  ) => {
    const id = unique('GHSA-rm');
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: at,
        syncedAt: at,
        isMalicious: opts.malicious ?? false,
        withdrawn: opts.withdrawn ?? null,
        aliases: [],
        raw: {},
        ranges: opts.versions
          ? undefined
          : {
              create: [
                {
                  ecosystem: 'npm',
                  name,
                  rangeType: 'SEMVER',
                  introduced: '0',
                  fixed: opts.fixed ?? '2.0.0',
                },
              ],
            },
        versions: opts.versions
          ? {
              create: opts.versions.map(version => ({
                ecosystem: 'npm',
                name,
                version,
              })),
            }
          : undefined,
      },
    });
    return id;
  };

  /** A snapshot with its own set, and (unless `head` is false) the head of `ref` pointing to it. */
  const setHead = async (
    fx: Fx,
    ref: string,
    packages: Array<[string, string]>,
    lastSeenAt: Date = ago(1)
  ) => {
    const set = await db.componentSet.create({
      data: {
        projectId: fx.projectId,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: packages.length,
        createdAt: lastSeenAt,
        components: {
          createMany: {
            data: packages.map(([name, version]) => ({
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
        projectId: fx.projectId,
        componentSetId: set.id,
        ref,
        lockfileKind: 'pnpm-lock',
        createdAt: lastSeenAt,
      },
    });
    await db.projectRefHead.upsert({
      where: { projectId_ref: { projectId: fx.projectId, ref } },
      create: {
        projectId: fx.projectId,
        ref,
        snapshotId: snapshot.id,
        lastSeenAt,
      },
      update: { snapshotId: snapshot.id, lastSeenAt },
    });
  };

  const findings = (fx: Fx) =>
    db.projectFinding.findMany({
      where: { projectId: fx.projectId },
      orderBy: [{ advisoryId: 'asc' }, { name: 'asc' }, { version: 'asc' }],
    });

  const check = (fx: Fx, packages: Array<[string, string]>, ref = 'main') =>
    runCheck(db, { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW }, {
      ref,
      lockfileKind: 'pnpm-lock',
      components: packages.map(([name, version]) => ({
        ecosystem: 'npm',
        name,
        version,
        direct: true,
        dev: false,
      })),
    } as never);

  const rematch = (runId: string) => rematchRun(db, runId, { now: () => NOW });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `rm-${stamp}`, slug: `rm-${stamp}` },
      })
    ).id;
    ({ runCheck, flushSuspiciousNotifications: flush } =
      await import('@/app/lib/supply-chain/check-service'));
    // A detection hands its notification to the queue: no Redis here, and nothing is delivered
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  afterEach(async () => {
    await flush();
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.auditLog.deleteMany({
      where: { action: 'supply_chain.submission.suspicious' },
    });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('creates a finding for an advisory that came out after the check, with notifiedAt NULL', async () => {
    const fx = await newProject();
    const pkg = unique('lodash');
    await setHead(fx, 'main', [[pkg, '1.0.0']]);
    const other = await newProject();
    await setHead(other, 'main', [[pkg, '2.1.0']]); // fixed version
    const run = await newRun(NOW);
    const advisoryId = await newAdvisory(pkg, NOW);

    const result = await rematch(run.id);

    expect(result).toMatchObject({
      outcome: 'rematched',
      opened: 1,
      reopened: 0,
      resolved: 0,
    });
    const rows = await findings(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      advisoryId,
      name: pkg,
      version: '1.0.0',
      ecosystem: 'npm',
      isMalicious: false,
      notifiedAt: null,
      resolvedAt: null,
      openedAt: NOW,
      firstSeenAt: NOW,
    });
    expect(await findings(other)).toHaveLength(0);
    expect(
      (await db.osvSyncRun.findUniqueOrThrow({ where: { id: run.id } }))
        .rematchedAt
    ).toEqual(NOW);
  });

  it('matches an explicitly listed version, and only heads seen in the last 30 days', async () => {
    const recent = await newProject();
    const old = await newProject();
    const deleted = await newProject();
    const pkg = unique('listed');
    await setHead(recent, 'main', [[pkg, '3.0.0']], ago(29));
    await setHead(old, 'main', [[pkg, '3.0.0']], ago(31));
    await setHead(deleted, 'main', [[pkg, '3.0.0']]);
    await db.supplyChainProject.update({
      where: { id: deleted.projectId },
      data: { deletedAt: ago(1) },
    });
    const run = await newRun(NOW);
    await newAdvisory(pkg, NOW, { versions: ['3.0.0'], malicious: true });

    await rematch(run.id);

    expect(await findings(recent)).toHaveLength(1);
    expect((await findings(recent))[0]!.isMalicious).toBe(true);
    expect(await findings(old)).toHaveLength(0);
    expect(await findings(deleted)).toHaveLength(0);
  });

  it('an advisory that becomes malicious clears an acknowledgement given before (SEC-1 / CRO-3)', async () => {
    const fx = await newProject();
    const pkg = unique('flip');
    await setHead(fx, 'main', [[pkg, '1.0.0']]);
    const first = await newRun(ago(1));
    const advisoryId = await newAdvisory(pkg, ago(1));
    await rematch(first.id);
    await db.projectFinding.updateMany({
      where: { advisoryId },
      data: { acknowledgedAt: ago(1) },
    });
    await db.osvAdvisory.update({
      where: { id: advisoryId },
      data: { isMalicious: true, syncedAt: NOW, modified: NOW },
    });

    await rematch((await newRun(NOW)).id);

    const [row] = await findings(fx);
    expect(row).toMatchObject({ isMalicious: true, acknowledgedAt: null });
  });

  it('only looks at the advisories that the run updated (syncedAt >= startedAt)', async () => {
    const fx = await newProject();
    const pkg = unique('older');
    await setHead(fx, 'main', [[pkg, '1.0.0']]);
    await newAdvisory(pkg, ago(2)); // stored by an earlier run
    const run = await newRun(NOW);

    const result = await rematch(run.id);

    expect(result.advisories).toBe(0);
    expect(await findings(fx)).toHaveLength(0);
  });

  it('is idempotent: the same run twice gives the same rows (ids, openedAt, notifiedAt)', async () => {
    const fx = await newProject();
    const pkg = unique('twice');
    await setHead(fx, 'main', [
      [pkg, '1.0.0'],
      [pkg, '1.5.0'],
    ]);
    const run = await newRun(NOW);
    await newAdvisory(pkg, NOW);

    await rematch(run.id);
    const first = await findings(fx);
    expect(first).toHaveLength(2);
    // a notification went out for one of them in between
    await db.projectFinding.update({
      where: { id: first[0]!.id },
      data: { notifiedAt: ago(0.5) },
    });
    const before = await findings(fx);
    await db.osvSyncRun.update({
      where: { id: run.id },
      data: { rematchedAt: null },
    });

    const again = await rematchRun(db, run.id, {
      now: () => new Date(NOW.getTime() + 3600_000),
    });

    expect(again).toMatchObject({ opened: 0, reopened: 0, resolved: 0 });
    expect(await findings(fx)).toEqual(before);
  });

  it('does nothing for a run that is already re-matched, still running, skipped or unknown', async () => {
    const fx = await newProject();
    const pkg = unique('noop');
    await setHead(fx, 'main', [[pkg, '1.0.0']]);
    await newAdvisory(pkg, NOW);
    const done = await newRun(NOW, 'succeeded', { rematchedAt: NOW });
    const running = await newRun(NOW, 'running');
    const skipped = await newRun(NOW, 'skipped');

    for (const id of [done.id, running.id, skipped.id, randomUUID()])
      expect((await rematch(id)).outcome).toBe('noop');

    expect(await findings(fx)).toHaveLength(0);
  });

  describe('resolve', () => {
    it('R2: resolves when the advisory is withdrawn', async () => {
      const fx = await newProject();
      const pkg = unique('wd');
      await setHead(fx, 'main', [[pkg, '1.0.0']]);
      const advisoryId = await newAdvisory(pkg, ago(1));
      await rematch((await newRun(ago(1))).id);
      expect((await findings(fx))[0]!.resolvedAt).toBeNull();

      await db.osvAdvisory.update({
        where: { id: advisoryId },
        data: { withdrawn: NOW, syncedAt: NOW, modified: NOW },
      });
      const result = await rematch((await newRun(NOW)).id);

      expect(result.resolved).toBe(1);
      expect((await findings(fx))[0]!.resolvedAt).toEqual(NOW);
    });

    it('R2: resolves when the advisory no longer matches the version, and reopens when it matches again', async () => {
      const fx = await newProject();
      const pkg = unique('narrow');
      await setHead(fx, 'main', [[pkg, '1.0.0']]);
      const advisoryId = await newAdvisory(pkg, ago(2));
      await rematch((await newRun(ago(2))).id);
      await db.projectFinding.updateMany({
        where: { projectId: fx.projectId },
        data: { notifiedAt: ago(1.5) },
      });

      // The range is corrected to end before 1.0.0
      await db.osvAffectedRange.updateMany({
        where: { advisoryId },
        data: { fixed: '0.9.0' },
      });
      await db.osvAdvisory.update({
        where: { id: advisoryId },
        data: { syncedAt: ago(1) },
      });
      expect((await rematch((await newRun(ago(1))).id)).resolved).toBe(1);
      expect((await findings(fx))[0]!.resolvedAt).toEqual(NOW);

      // ... and widened again: the finding comes back, notifiedAt stays, openedAt moves to the reopening
      await db.osvAffectedRange.updateMany({
        where: { advisoryId },
        data: { fixed: '2.0.0' },
      });
      await db.osvAdvisory.update({
        where: { id: advisoryId },
        data: { syncedAt: NOW },
      });
      const later = new Date(NOW.getTime() + 3600_000);
      const result = await rematchRun(db, (await newRun(NOW)).id, {
        now: () => later,
      });

      expect(result).toMatchObject({ opened: 0, reopened: 1 });
      expect((await findings(fx))[0]).toMatchObject({
        resolvedAt: null,
        openedAt: later,
        notifiedAt: ago(1.5),
      });
    });

    it('R1 in the re-match: resolves a finding whose version is in no head any more', async () => {
      const fx = await newProject();
      const pkg = unique('r1');
      await setHead(fx, 'main', [[pkg, '1.0.0']]);
      await newAdvisory(pkg, ago(1));
      await rematch((await newRun(ago(1))).id);
      // The head moved to a set without the package; nothing evaluated yet
      await setHead(fx, 'main', [[unique('else'), '1.0.0']]);
      expect((await findings(fx))[0]!.resolvedAt).toBeNull();

      const advisoryId = (await findings(fx))[0]!.advisoryId;
      await db.osvAdvisory.update({
        where: { id: advisoryId },
        data: { syncedAt: NOW },
      });
      await rematch((await newRun(NOW)).id);

      expect((await findings(fx))[0]!.resolvedAt).toEqual(NOW);
    });

    it('R1 in the CI check: resolves when the new head has no such version, and reopens it when it comes back', async () => {
      const fx = await newProject();
      const pkg = unique('ci');
      const other = unique('keep');
      await newAdvisory(pkg, NOW);
      await check(fx, [
        [pkg, '1.0.0'],
        [other, '1.0.0'],
      ]);
      const [created] = await findings(fx);
      expect(created).toMatchObject({ resolvedAt: null, version: '1.0.0' });
      await db.projectFinding.update({
        where: { id: created!.id },
        data: { notifiedAt: ago(3), openedAt: ago(3) },
      });

      await check(fx, [[other, '1.0.0']]);
      expect((await findings(fx))[0]!.resolvedAt).toEqual(NOW);

      await check(fx, [
        [pkg, '1.0.0'],
        [other, '1.0.0'],
      ]);
      expect((await findings(fx))[0]).toMatchObject({
        resolvedAt: null,
        openedAt: NOW,
        notifiedAt: ago(3),
      });
    });

    it('R1 in the CI check: a version that is still in another ref head stays open', async () => {
      const fx = await newProject();
      const pkg = unique('two-refs');
      await newAdvisory(pkg, NOW);
      await check(fx, [[pkg, '1.0.0']], 'main');
      await check(fx, [[pkg, '1.0.0']], 'release');

      await check(fx, [[unique('else'), '1.0.0']], 'main');

      expect((await findings(fx))[0]!.resolvedAt).toBeNull();
    });

    it('R1 in the retention job: resolves after it deleted the last head that had the version', async () => {
      const fx = await newProject();
      const pkg = unique('ret');
      await setHead(fx, 'old-branch', [[pkg, '1.0.0']], ago(40));
      await setHead(fx, 'main', [[unique('else'), '1.0.0']], ago(1));
      await newAdvisory(pkg, NOW);
      await rematch((await newRun(NOW)).id);
      // The old head is outside the 30 days, so it was not matched: open the finding as an earlier check would have
      expect(await findings(fx)).toHaveLength(0);
      const advisoryId = advisoryIds[advisoryIds.length - 1]!;
      await db.projectFinding.create({
        data: {
          projectId: fx.projectId,
          advisoryId,
          ecosystem: 'npm',
          name: pkg,
          version: '1.0.0',
        },
      });
      // a second finding whose version main still has must stay open
      await setHead(fx, 'release', [[pkg, '1.1.0']], ago(2));
      await db.projectFinding.create({
        data: {
          projectId: fx.projectId,
          advisoryId,
          ecosystem: 'npm',
          name: pkg,
          version: '1.1.0',
        },
      });

      await runRetention(db, { now: NOW });

      expect(
        (
          await db.projectRefHead.findMany({
            where: { projectId: fx.projectId },
          })
        )
          .map(h => h.ref)
          .sort()
      ).toEqual(['main', 'release']);
      const rows = await findings(fx);
      expect(rows.find(f => f.version === '1.0.0')!.resolvedAt).toEqual(NOW);
      expect(rows.find(f => f.version === '1.1.0')!.resolvedAt).toBeNull();
    });
  });

  it('re-matches every advisory of a run when the batch size is 1', async () => {
    const fx = await newProject();
    const pkgs = [unique('b1'), unique('b2'), unique('b3')];
    await setHead(
      fx,
      'main',
      pkgs.map(p => [p, '1.0.0'])
    );
    const run = await newRun(NOW);
    for (const p of pkgs) await newAdvisory(p, NOW);

    const result = await rematchRun(db, run.id, {
      now: () => NOW,
      advisoryBatchSize: 1,
    });

    expect(result).toMatchObject({ advisories: 3, opened: 3 });
    expect((await findings(fx)).map(f => f.name).sort()).toEqual(
      [...pkgs].sort()
    );
  });

  it('syncs isMalicious of an open finding with its advisory, leaving openedAt and notifiedAt alone', async () => {
    const fx = await newProject();
    const pkg = unique('mal');
    await setHead(fx, 'main', [[pkg, '1.0.0']]);
    const advisoryId = await newAdvisory(pkg, ago(2));
    await rematch((await newRun(ago(2))).id);
    await db.projectFinding.updateMany({
      where: { projectId: fx.projectId },
      data: { notifiedAt: ago(1.5) },
    });
    expect((await findings(fx))[0]!.isMalicious).toBe(false);

    await db.osvAdvisory.update({
      where: { id: advisoryId },
      data: { isMalicious: true, syncedAt: NOW },
    });
    const result = await rematch((await newRun(NOW)).id);

    expect(result).toMatchObject({ opened: 0, reopened: 0 });
    expect((await findings(fx))[0]).toMatchObject({
      isMalicious: true,
      resolvedAt: null,
      openedAt: NOW, // opened by the first re-match, not moved by the sync of isMalicious
      notifiedAt: ago(1.5),
    });
  });

  it('a failure in the transaction of the second project leaves rematchedAt NULL, and the re-run ends as if nothing had failed', async () => {
    const world = async (at: Date) => {
      const pkg = unique('fail');
      const a = await newProject();
      const b = await newProject();
      await setHead(a, 'main', [[pkg, '1.0.0']]);
      await setHead(b, 'main', [[pkg, '1.1.0']]);
      const run = await newRun(at);
      await newAdvisory(pkg, at);
      return { a, b, run };
    };
    const state = async (w: Awaited<ReturnType<typeof world>>) =>
      (await Promise.all([findings(w.a), findings(w.b)]))
        .flat()
        .map(f => ({
          version: f.version,
          resolvedAt: f.resolvedAt,
          openedAt: f.openedAt,
          notifiedAt: f.notifiedAt,
          isMalicious: f.isMalicious,
        }))
        .sort((x, y) => x.version.localeCompare(y.version));

    // The control is processed first: its advisory is older than the run of the failing world
    const control = await world(new Date(NOW.getTime() - 1000));
    await rematch(control.run.id);
    const expected = await state(control);
    expect(expected).toHaveLength(2);

    const failing = await world(NOW);
    const original = db.$transaction.bind(db);
    let calls = 0;
    const spy = vi.spyOn(db, '$transaction').mockImplementation(((
      ...args: unknown[]
    ) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error('injected failure'));
      return (original as (...a: unknown[]) => unknown)(...args);
    }) as never);
    await expect(rematch(failing.run.id)).rejects.toThrow('injected failure');
    spy.mockRestore();

    expect(
      (await db.osvSyncRun.findUniqueOrThrow({ where: { id: failing.run.id } }))
        .rematchedAt
    ).toBeNull();
    expect(await state(failing)).toHaveLength(1); // the first project was committed

    await rematch(failing.run.id);

    expect(
      (await db.osvSyncRun.findUniqueOrThrow({ where: { id: failing.run.id } }))
        .rematchedAt
    ).not.toBeNull();
    expect(await state(failing)).toEqual(expected);
  });

  it('the sweep finds finished runs without rematchedAt (not skipped, not running) and queues them by run id', async () => {
    // Other test files leave runs of their own in a shared database: only the runs made here are compared. The sweep
    // reads the oldest runs first with a limit, so these runs start before any other row can (1970) — with NOW in 2099
    // they would otherwise sort after the leftovers and could fall out of the limit (CRO-1).
    const at = (ms: number) => new Date(ms);
    const pending = await newRun(at(1000), 'partial');
    const failed = await newRun(at(2000), 'failed');
    const skipped = await newRun(at(2000), 'skipped');
    const running = await newRun(at(2000), 'running');
    const done = await newRun(at(2000), 'succeeded', { rematchedAt: at(3000) });
    const mine = [pending, failed, skipped, running, done].map(r => r.id);
    const add = vi.fn(async () => undefined);

    const found = await findRunsToRematch(db, 1000);
    expect(found.filter(id => mine.includes(id))).toEqual([
      pending.id,
      failed.id,
    ]);

    const queued = await sweepRematch(db, { add: add as never });

    expect(queued.filter(id => mine.includes(id))).toEqual([
      pending.id,
      failed.id,
    ]);
    expect(add).toHaveBeenCalledWith(
      'rematch-run',
      { runId: pending.id },
      expect.objectContaining({ jobId: pending.id })
    );
  });

  it('the retention job keeps a run that was not re-matched, and drops skipped and re-matched ones', async () => {
    const old = ago(120);
    const notYet = await newRun(old, 'partial');
    const done = await newRun(old, 'partial', { rematchedAt: old });
    const skipped = await newRun(old, 'skipped');
    await newRun(ago(1), 'succeeded', { rematchedAt: ago(1) }); // the latest success of the ecosystem

    await runRetention(db, { now: NOW, requireRematched: true });

    const left = (
      await db.osvSyncRun.findMany({
        where: { id: { in: [notYet.id, done.id, skipped.id] } },
      })
    ).map(r => r.id);
    expect(left).toEqual([notYet.id]);
  });

  it('the retention job keeps un-re-matched runs only while SUPPLY_CHAIN_REMATCH_ENABLED=true; with it off they go by age', async () => {
    const old = ago(120);
    await newRun(ago(1), 'succeeded', { rematchedAt: ago(1) }); // the latest success of the ecosystem
    const notYet = await newRun(old, 'partial');

    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', 'true');
    await runRetention(db, { now: NOW });
    expect(
      await db.osvSyncRun.findUnique({ where: { id: notYet.id } })
    ).not.toBeNull();

    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', '');
    await runRetention(db, { now: NOW });
    expect(
      await db.osvSyncRun.findUnique({ where: { id: notYet.id } })
    ).toBeNull();
  });

  describe('the project lock', () => {
    it('a re-match of a project waits while another transaction holds its lock', async () => {
      const fx = await newProject();
      const pkg = unique('lock');
      await setHead(fx, 'main', [[pkg, '1.0.0']]);
      const run = await newRun(NOW);
      await newAdvisory(pkg, NOW);

      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let locked!: () => void;
      const gotLock = new Promise<void>(resolve => (locked = resolve));
      const holder = db.$transaction(
        async tx => {
          await lockProject(tx, fx.projectId);
          locked();
          await held;
        },
        { timeout: 30_000 }
      );
      await gotLock;

      let finished = false;
      const job = rematch(run.id).then(r => {
        finished = true;
        return r;
      });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(finished).toBe(false);
      expect(await findings(fx)).toHaveLength(0);

      release();
      await holder;
      expect((await job).opened).toBe(1);
    });

    it('a CI check waits for the lock of its project too, and other projects are not held up', async () => {
      const fx = await newProject();
      const free = await newProject();
      const pkg = unique('lock-ci');
      await newAdvisory(pkg, NOW);

      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let locked!: () => void;
      const gotLock = new Promise<void>(resolve => (locked = resolve));
      const holder = db.$transaction(
        async tx => {
          await lockProject(tx, fx.projectId);
          locked();
          await held;
        },
        { timeout: 30_000 }
      );
      await gotLock;

      let finished = false;
      const blocked = check(fx, [[pkg, '1.0.0']]).then(r => {
        finished = true;
        return r;
      });
      await check(free, [[pkg, '1.0.0']]); // not blocked
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(finished).toBe(false);

      release();
      await holder;
      await blocked;
      expect(await findings(fx)).toHaveLength(1);
    });

    it('a CI check still answers with its verdict when the project lock cannot be taken in time (lock_timeout)', async () => {
      const { createPrismaClient } = await import('@/lib/prisma-client');
      const quick = createPrismaClient({}, {
        connectionString: url,
        max: 5,
        lock_timeout: 300,
      } as never);
      try {
        const fx = await newProject();
        const pkg = unique('lock-to');
        await newAdvisory(pkg, NOW);
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let locked!: () => void;
        const gotLock = new Promise<void>(resolve => (locked = resolve));
        const holder = db.$transaction(
          async tx => {
            await lockProject(tx, fx.projectId);
            locked();
            await held;
          },
          { timeout: 30_000 }
        );
        await gotLock;

        const response = await runCheck(
          quick,
          { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
          {
            ref: 'main',
            lockfileKind: 'pnpm-lock',
            components: [
              {
                ecosystem: 'npm',
                name: pkg,
                version: '1.0.0',
                direct: true,
                dev: false,
              },
            ],
          } as never
        );

        // The verdict is there; the finding was not recorded, and the submission (the head) was
        expect(response.findings).toHaveLength(1);
        expect(await findings(fx)).toHaveLength(0);
        expect(
          await db.projectRefHead.count({ where: { projectId: fx.projectId } })
        ).toBe(1);

        release();
        await holder;
        // The next check of the project records it
        await check(fx, [[pkg, '1.0.0']]);
        expect(await findings(fx)).toHaveLength(1);
      } finally {
        await quick.$disconnect();
      }
    });

    it('the retention job deletes the heads of more projects than one chunk, closing the findings of each', async () => {
      const count = HEAD_PROJECT_CHUNK * 2 + 10;
      const pkg = unique('chunk');
      const advisoryId = await newAdvisory(pkg, NOW);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const fx = await newProject();
        ids.push(fx.projectId);
        await setHead(fx, 'old-branch', [[pkg, '1.0.0']], ago(40));
        await setHead(fx, 'main', [[unique('else'), '1.0.0']], ago(1));
      }
      await db.projectFinding.createMany({
        data: ids.map(projectId => ({
          projectId,
          advisoryId,
          ecosystem: 'npm',
          name: pkg,
          version: '1.0.0',
        })),
      });

      await runRetention(db, { now: NOW });

      expect(
        await db.projectRefHead.count({ where: { projectId: { in: ids } } })
      ).toBe(count);
      expect(
        await db.projectFinding.count({
          where: { projectId: { in: ids }, resolvedAt: NOW },
        })
      ).toBe(count);
    });

    it('the retention job waits for the lock of a project whose heads it deletes', async () => {
      const fx = await newProject();
      const pkg = unique('lock-ret');
      await setHead(fx, 'old-branch', [[pkg, '1.0.0']], ago(40));
      await setHead(fx, 'main', [[unique('else'), '1.0.0']], ago(1));

      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let locked!: () => void;
      const gotLock = new Promise<void>(resolve => (locked = resolve));
      const holder = db.$transaction(
        async tx => {
          await lockProject(tx, fx.projectId);
          locked();
          await held;
        },
        { timeout: 30_000 }
      );
      await gotLock;

      let finished = false;
      const job = runRetention(db, { now: NOW }).then(r => {
        finished = true;
        return r;
      });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(finished).toBe(false);
      expect(
        await db.projectRefHead.count({ where: { projectId: fx.projectId } })
      ).toBe(2);

      release();
      await holder;
      await job;
      expect(
        await db.projectRefHead.count({ where: { projectId: fx.projectId } })
      ).toBe(1);
    });

    it('a CI check that drops a version and a re-match of its advisory end with the finding resolved, whichever finishes first (order independence; the lock itself is tested above)', async () => {
      for (let i = 0; i < 6; i++) {
        const fx = await newProject();
        const pkg = unique('race');
        const keep = unique('keep');
        await setHead(fx, 'main', [
          [pkg, '1.0.0'],
          [keep, '1.0.0'],
        ]);
        const run = await newRun(new Date(NOW.getTime() + i));
        await newAdvisory(pkg, new Date(NOW.getTime() + i));

        await Promise.all([
          check(fx, [[keep, '1.0.0']]),
          rematchRun(db, run.id, { now: () => NOW }),
        ]);

        const rows = await findings(fx);
        expect(rows.filter(f => f.resolvedAt === null)).toEqual([]);
      }
    });

    it('a CI check that adds a version and a re-match of its advisory end with exactly one open finding, whichever finishes first (order independence; the lock itself is tested above)', async () => {
      for (let i = 0; i < 6; i++) {
        const fx = await newProject();
        const pkg = unique('race-add');
        const keep = unique('keep');
        await setHead(fx, 'main', [[keep, '1.0.0']]);
        const run = await newRun(new Date(NOW.getTime() + i));
        await newAdvisory(pkg, new Date(NOW.getTime() + i));

        await Promise.all([
          check(fx, [
            [keep, '1.0.0'],
            [pkg, '1.0.0'],
          ]),
          rematchRun(db, run.id, { now: () => NOW }),
        ]);

        const rows = await findings(fx);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.resolvedAt).toBeNull();
      }
    });
  });
});

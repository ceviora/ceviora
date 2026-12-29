// @vitest-environment node
/**
 * The limits of one match against a real PostgreSQL (ADR-0023 section 7, SEC-4 of ADR-0032 PR-3): a CI check past the
 * evaluation limit answers unknown and fails, a malicious finding still makes it compromised and is recorded, R1 does
 * not resolve a finding that was not evaluated, and a re-match limits one project without holding the others. Set up as
 * ci-check-pypi.db.test.ts says.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2096-09-01T12:00:00Z');
const HOUR = 60 * 60 * 1000;
// 20 000 prereleases x 13 ranges = 260 000 evaluations, past the limit of 250 000
const VARIANTS = 20_000;
const RANGES = 13;

const limitedCounter = async (labels: Record<string, string>) =>
  (
    await metricsRegistry
      .getSingleMetric('ceviora_ci_check_match_limited_total')!
      .get()
  ).values.find(v =>
    Object.entries(labels).every(([k, x]) => v.labels[k] === x)
  )?.value ?? 0;

describe.skipIf(!url)('the limits of one match against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let service: typeof import('@/app/lib/supply-chain/check-service');
  let rematchRun: typeof import('@/app/lib/supply-chain/rematch').rematchRun;
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async () => {
    const n = unique('lim');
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
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { projectId: project.id, tokenId: token.id };
  };
  type Fx = Awaited<ReturnType<typeof newProject>>;

  const submit = (fx: Fx, versions: string[], name: string, now = NOW) =>
    service.runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now },
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        components: versions.map(version => ({
          ecosystem: 'npm',
          name,
          version,
          direct: true,
          dev: false,
        })),
      } as never
    );

  const submitComponents = (
    fx: Fx,
    components: Array<{ name: string; version: string }>,
    now = NOW
  ) =>
    service.runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now },
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        components: components.map(c => ({
          ecosystem: 'npm',
          ...c,
          direct: true,
          dev: false,
        })),
      } as never
    );

  const prereleases = (n: number) =>
    Array.from({ length: n }, (_, i) => `1.0.0-l${i}`);

  /** An npm advisory with one SEMVER range of the package (or a listed version). */
  const advisory = async (
    name: string,
    opts: {
      malicious?: boolean;
      introduced?: string;
      fixed?: string;
      listed?: string;
      syncedAt?: Date;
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
        raw: {},
        ranges: opts.listed
          ? undefined
          : {
              create: [
                {
                  ecosystem: 'npm',
                  name,
                  rangeType: 'SEMVER',
                  introduced: opts.introduced ?? '0',
                  fixed: opts.fixed ?? null,
                },
              ],
            },
        versions: opts.listed
          ? { create: [{ ecosystem: 'npm', name, version: opts.listed }] }
          : undefined,
      },
    });
    return id;
  };

  /** Resolves once a session of this database waits on a lock (a submission blocked by a held transaction). */
  const waitForLockWaiter = async () => {
    for (let i = 0; i < 200; i++) {
      const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`
        SELECT count(*) AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (row!.waiting > 0n) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('no session waited on a lock within 10 s');
  };

  /** A fresh npm sync, so that a verdict is not stale. */
  const freshSync = () =>
    db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: NOW,
        finishedAt: new Date(NOW.getTime() + 1000),
        rematchedAt: NOW,
      },
    });

  /** RANGES vulnerable advisories whose range no prerelease of 1.0.0 is in (2.0.0 up to 3.0.0). */
  const outOfRange = async (name: string, syncedAt = NOW) => {
    const ids: string[] = [];
    for (let i = 0; i < RANGES; i++)
      ids.push(
        await advisory(name, { introduced: '2.0.0', fixed: '3.0.0', syncedAt })
      );
    return ids;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `lim-${stamp}`, slug: `lim-${stamp}` },
      })
    ).id;
    service = await import('@/app/lib/supply-chain/check-service');
    ({ rematchRun } = await import('@/app/lib/supply-chain/rematch'));
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
  });
  afterEach(async () => {
    await service.flushSuspiciousNotifications();
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvSyncRun.deleteMany({ where: { ecosystem: 'npm' } });
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('answers unknown and fails past the evaluation limit, with no finding recorded, and counts it', async () => {
    await freshSync();
    const name = unique('electron');
    await outOfRange(name);
    const before = await limitedCounter({
      ecosystem: 'npm',
      limit: 'evaluations',
      scope: 'check',
    });
    const fx = await newProject();

    const started = performance.now();
    const verdict = await submit(fx, prereleases(VARIANTS), name);
    expect(performance.now() - started).toBeLessThan(15_000);

    expect(verdict.status).toBe('unknown');
    expect(verdict.fail).toBe(true);
    expect(verdict.unknown).toBe(VARIANTS);
    expect(verdict.findings).toEqual([]);
    expect(
      await db.projectFinding.count({ where: { projectId: fx.projectId } })
    ).toBe(0);
    expect(
      await limitedCounter({
        ecosystem: 'npm',
        limit: 'evaluations',
        scope: 'check',
      })
    ).toBe(before + 1);
  });

  it('still answers compromised and records the malicious finding when the vulnerable ones are left out', async () => {
    const name = unique('electron');
    await outOfRange(name);
    const malicious = await advisory(name, {
      malicious: true,
      listed: '1.0.0-l7',
    });
    const fx = await newProject();

    const verdict = await submit(fx, prereleases(VARIANTS), name);

    expect(verdict.status).toBe('compromised');
    expect(verdict.fail).toBe(true);
    expect(verdict.findings.map(f => [f.advisoryId, f.version])).toEqual([
      [malicious, '1.0.0-l7'],
    ]);
    expect(
      await db.projectFinding.findMany({
        where: { projectId: fx.projectId },
        select: { advisoryId: true, version: true, isMalicious: true },
      })
    ).toEqual([
      { advisoryId: malicious, version: '1.0.0-l7', isMalicious: true },
    ]);
  });

  it('does not resolve an open finding that a limited check did not evaluate (R1 looks at the head only)', async () => {
    await freshSync();
    const name = unique('electron');
    const ids = await outOfRange(name);
    const fx = await newProject();
    // 2.5.0 is in every range: an open finding per advisory
    const first = await submit(fx, ['2.5.0'], name);
    expect(first.findings).toHaveLength(RANGES);

    // The same head plus the variants: the vulnerable advisories are left out, and 2.5.0 is still in the head
    const limited = await submit(
      fx,
      ['2.5.0', ...prereleases(VARIANTS)],
      name,
      new Date(NOW.getTime() + HOUR)
    );
    expect(limited.status).toBe('unknown');
    const open = await db.projectFinding.findMany({
      where: { projectId: fx.projectId, resolvedAt: null },
      select: { advisoryId: true },
      orderBy: { advisoryId: 'asc' },
    });
    expect(open.map(f => f.advisoryId)).toEqual([...ids].sort());

    // 2.5.0 leaves the head: R1 closes them as before
    await submit(fx, ['4.0.0'], name, new Date(NOW.getTime() + 2 * HOUR));
    expect(
      await db.projectFinding.count({
        where: { projectId: fx.projectId, resolvedAt: null },
      })
    ).toBe(0);
  });

  it('limits one project in a re-match, and still matches the other projects of the batch', async () => {
    const name = unique('electron');
    const flood = await newProject();
    const other = await newProject();
    await submit(flood, prereleases(VARIANTS), name);
    await submit(other, ['2.5.0'], name);

    const later = new Date(NOW.getTime() + HOUR);
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: later,
        finishedAt: new Date(later.getTime() + 1000),
      },
    });
    // Stored by the run: the checks above did not see them
    const ids = [];
    for (let i = 0; i < RANGES; i++)
      ids.push(
        await advisory(name, {
          introduced: '0',
          fixed: '3.0.0',
          syncedAt: later,
        })
      );
    const before = await limitedCounter({
      ecosystem: 'npm',
      limit: 'evaluations',
      scope: 'rematch',
    });

    await rematchRun(db, run.id, { now: () => later });

    expect(
      await db.osvSyncRun.findUniqueOrThrow({
        where: { id: run.id },
        select: { rematchedAt: true },
      })
    ).toEqual({ rematchedAt: expect.any(Date) });
    expect(
      await db.projectFinding.count({
        where: { projectId: other.projectId, resolvedAt: null },
      })
    ).toBe(RANGES);
    expect(
      await db.projectFinding.count({ where: { projectId: flood.projectId } })
    ).toBe(0);
    expect(
      await limitedCounter({
        ecosystem: 'npm',
        limit: 'evaluations',
        scope: 'rematch',
      })
    ).toBe(before + 1);

    // The same run again writes the same rows
    await db.osvSyncRun.update({
      where: { id: run.id },
      data: { rematchedAt: null },
    });
    await rematchRun(db, run.id, { now: () => later });
    expect(
      await db.projectFinding.count({ where: { advisoryId: { in: ids } } })
    ).toBe(RANGES);
  });

  it('keeps no vulnerable finding of a project whose re-match finds more than the findings limit', async () => {
    const name = unique('electron');
    const flood = await newProject();
    const other = await newProject();
    // 5 001 variants: few evaluations for one range, but one finding more than the limit
    await submit(flood, prereleases(5_001), name);
    await submit(other, ['2.5.0'], name);

    const later = new Date(NOW.getTime() + HOUR);
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: later,
        finishedAt: new Date(later.getTime() + 1000),
      },
    });
    await advisory(name, { introduced: '0', fixed: '3.0.0', syncedAt: later });
    const before = await limitedCounter({
      ecosystem: 'npm',
      limit: 'findings',
      scope: 'rematch',
    });

    await rematchRun(db, run.id, { now: () => later });

    expect(
      await db.projectFinding.count({ where: { projectId: flood.projectId } })
    ).toBe(0);
    expect(
      await db.projectFinding.count({ where: { projectId: other.projectId } })
    ).toBe(1);
    expect(
      await limitedCounter({
        ecosystem: 'npm',
        limit: 'findings',
        scope: 'rematch',
      })
    ).toBe(before + 1);
  });

  it('finds a malicious package that a re-match meets among many variants: the malicious group is never left out whole (SEC-7)', async () => {
    const flooded = unique('electron');
    // Sorts before the variants, so it is in the first components that fit
    const evil = unique('aaa-evil');
    const fx = await newProject();
    await submitComponents(fx, [
      ...prereleases(VARIANTS).map(version => ({ name: flooded, version })),
      { name: evil, version: '1.0.0' },
    ]);

    const later = new Date(NOW.getTime() + HOUR);
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: later,
        finishedAt: new Date(later.getTime() + 1000),
      },
    });
    // 13 malicious ranges that no variant is in: 260 000 evaluations, past the limit
    for (let i = 0; i < RANGES; i++)
      await advisory(flooded, {
        malicious: true,
        introduced: '2.0.0',
        fixed: '3.0.0',
        syncedAt: later,
      });
    const mal = await advisory(evil, {
      malicious: true,
      listed: '1.0.0',
      syncedAt: later,
    });
    const before = await limitedCounter({
      ecosystem: 'npm',
      limit: 'evaluations',
      scope: 'rematch',
    });

    await rematchRun(db, run.id, { now: () => later });

    expect(
      await db.projectFinding.findMany({
        where: { projectId: fx.projectId },
        select: { advisoryId: true, name: true, isMalicious: true },
      })
    ).toEqual([{ advisoryId: mal, name: evil, isMalicious: true }]);
    expect(
      await limitedCounter({
        ecosystem: 'npm',
        limit: 'evaluations',
        scope: 'rematch',
      })
    ).toBe(before + 1);
  });

  it('moves the head to a later submission of the same ecosystem that waited on another writer (TPA-8, CRO-7, SEC-6)', async () => {
    await freshSync();
    const fx = await newProject();
    const first = unique('left-pad');
    await submitComponents(fx, [{ name: first, version: '1.0.0' }]);
    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      select: { snapshot: { select: { componentSetId: true } } },
    });
    // A finding of the later lockfile only: R1 must not close it as "in no head"
    const later = unique('lodash');
    const id = await advisory(later, { fixed: '3.0.0' });

    let submission: Promise<unknown> | undefined;
    await db.$transaction(
      async tx => {
        // Another writer moves the head to a snapshot that its transaction has not committed yet
        const snapshot = await tx.dependencySnapshot.create({
          data: {
            projectId: fx.projectId,
            componentSetId: head.snapshot.componentSetId,
            ref: 'main',
            lockfileKind: 'pnpm-lock',
          },
        });
        await tx.projectRefHead.update({
          where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
          data: {
            snapshotId: snapshot.id,
            lastSeenAt: new Date(NOW.getTime() + HOUR),
          },
        });
        // A later submission starts and waits on the head's row
        submission = submitComponents(
          fx,
          [{ name: later, version: '2.5.0' }],
          new Date(NOW.getTime() + 2 * HOUR)
        );
        // Commit only once the submission waits on a lock (CRO-12): otherwise it could run after the commit and pass
        // whatever the upsert does
        await waitForLockWaiter();
      },
      { timeout: 20_000 }
    );
    await submission;

    const moved = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      select: {
        lastSeenAt: true,
        snapshot: {
          select: {
            componentSet: {
              select: { components: { select: { name: true } } },
            },
          },
        },
      },
    });
    expect(moved.lastSeenAt).toEqual(new Date(NOW.getTime() + 2 * HOUR));
    expect(moved.snapshot.componentSet.components).toEqual([{ name: later }]);
    expect(
      await db.projectFinding.count({
        where: { projectId: fx.projectId, advisoryId: id, resolvedAt: null },
      })
    ).toBe(1);
  });

  it('serializes the submissions of one ref only: another ref of the project does not wait on its lock (SEC-10)', async () => {
    const fx = await newProject();
    const name = unique('left-pad');
    await submitComponents(fx, [{ name, version: '1.0.0' }]);

    let sameRef: Promise<unknown> | undefined;
    let sameRefDone = false;
    await db.$transaction(
      async tx => {
        await service.lockRef(tx, fx.projectId, 'main');
        // Another ref of the same project goes through while 'main' is held
        const other = await service.runCheck(
          db,
          {
            projectId: fx.projectId,
            tokenId: fx.tokenId,
            now: new Date(NOW.getTime() + HOUR),
          },
          {
            ref: 'release',
            lockfileKind: 'pnpm-lock',
            failOnVulnerable: false,
            components: [
              {
                ecosystem: 'npm',
                name,
                version: '1.0.0',
                direct: true,
                dev: false,
              },
            ],
          } as never
        );
        expect(other.status).not.toBe('unknown');
        // The same ref waits for the held lock
        sameRef = submitComponents(
          fx,
          [{ name, version: '1.0.1' }],
          new Date(NOW.getTime() + 2 * HOUR)
        ).then(() => {
          sameRefDone = true;
        });
        await waitForLockWaiter();
        expect(sameRefDone).toBe(false);
      },
      { timeout: 20_000 }
    );
    await sameRef;
    expect(sameRefDone).toBe(true);
  });
});

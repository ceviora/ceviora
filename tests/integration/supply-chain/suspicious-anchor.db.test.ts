// @vitest-environment node
/**
 * SEC-1b (ADR-0023): the anchor of a ref against a real PostgreSQL. The window of SEC-1 misses a thief who removes 49%
 * every 7 days; the anchor (the set the ref had when the team was last told) does not move with the window, and is
 * compared by package name. A lost anchor (or a head from before J2) is anchored again to the oldest set the ref still
 * has and compared in the same transaction. Retention keeps an anchor set whatever its age.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/suspicious-anchor.db.test.ts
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
import { EmailService } from '@/app/lib/services/email';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { runRetention } from '@/app/lib/supply-chain/retention';
import {
  anchorDiffQuery,
  resolveAnchor,
  withHashJoin,
} from '@/app/lib/supply-chain/suspicious';
import { Prisma } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ACTION = 'supply_chain.submission.suspicious';
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)('the anchor of a ref (SEC-1b)', () => {
  let db: PrismaClient;
  let teamId: string;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  let flush: () => Promise<void>;
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  let deliverSuspicious: typeof import('@/app/lib/supply-chain/suspicious-delivery').deliverSuspicious;
  let owner: { id: string };
  let seq = 0;
  const tag = `anchor-${Date.now()}`;
  const T0 = new Date(Date.now() + DAY);
  const at = (days: number) => new Date(T0.getTime() + days * DAY);

  /** The packages `prefix-from` .. `prefix-(to-1)`, at the given version. */
  const range = (from: number, to: number, version = '1.0.0', prefix = 'pkg') =>
    Array.from({ length: Math.max(0, to - from) }, (_, i) => ({
      ecosystem: 'npm',
      name: `${prefix}-${from + i}`,
      version,
      direct: true,
      dev: false,
    }));

  const newProject = async () => {
    seq += 1;
    const project = await db.supplyChainProject.create({
      data: { teamId, name: `a${seq}`, slug: `${tag}-${seq}` },
    });
    const t = generateProjectToken();
    const token = await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci-main',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 365 * DAY),
      },
    });
    return { projectId: project.id, tokenId: token.id };
  };
  type Fixture = Awaited<ReturnType<typeof newProject>>;

  const submit = async (
    fx: Fixture,
    now: Date,
    components: ReturnType<typeof range>,
    ref = 'main'
  ) => {
    await runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now },
      { ref, lockfileKind: 'pnpm-lock', failOnVulnerable: false, components }
    );
    await flush();
  };
  const head = (fx: Fixture, ref = 'main') =>
    db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref } },
      include: { snapshot: true },
    });
  const audits = (fx: Fixture) =>
    db.auditLog.findMany({
      where: { action: ACTION, resourceId: fx.projectId },
      orderBy: { createdAt: 'asc' },
    });
  const lostCount = async () =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_supply_chain_anchor_lost_total')!
        .get()
    ).values[0]?.value ?? 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
    owner = await db.user.create({
      data: {
        email: `${tag}-owner@example.test`,
        passwordHash: 'x',
        name: 'owner',
        emailVerified: true,
      },
    });
    await db.teamMember.create({
      data: { teamId, userId: owner.id, role: 'OWNER' },
    });
    ({ deliverSuspicious } =
      await import('@/app/lib/supply-chain/suspicious-delivery'));
    ({ runCheck, flushSuspiciousNotifications: flush } =
      await import('@/app/lib/supply-chain/check-service'));
    // A detection hands its notification to the queue: no Redis here, and nothing is delivered
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
  });
  afterEach(async () => {
    // Both columns are always written together: no head has a set without the time
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM project_ref_heads WHERE "anchorSetId" IS NOT NULL AND "anchorAt" IS NULL`;
    expect(n).toBe(0);
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    sendEmail?.mockRestore();
    if (db) {
      await flush();
      const projects = await db.supplyChainProject.findMany({
        where: { teamId },
        select: { id: true },
      });
      await db.auditLog.deleteMany({
        where: { action: ACTION, resourceId: { in: projects.map(p => p.id) } },
      });
      await db.team.delete({ where: { id: teamId } });
      await db.user.delete({ where: { id: owner.id } }).catch(() => undefined);
      await db.$disconnect();
    }
  });

  it("anchors a new ref to its first set, and both columns are the head's own", async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 10));

    const h = await head(fx);
    expect(h.anchorSetId).toBe(h.snapshot.componentSetId);
    expect(h.anchorAt).toEqual(T0);
  });

  it('detects a ref shrunk by 49% every 8 days, which the window alone misses, and re-anchors after telling the team', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 51)); // 49 of 100 names gone: under half
    expect(await audits(fx)).toHaveLength(0);
    await submit(fx, at(16), range(0, 26)); // 25 of 51 against the window, 74 of 100 against the anchor

    const rows = await audits(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      kind: 'components-dropped',
      basis: 'anchor',
      previousCount: 100,
      currentCount: 26,
      missingCount: 74,
      anchorAt: T0.toISOString(),
      notify: true,
    });
    // The team was told: the anchor is now the set it was told about
    const h = await head(fx);
    expect(h.anchorSetId).toBe(h.snapshot.componentSetId);
    expect(h.anchorAt).toEqual(at(16));
  });

  it('still names the window as the basis when a baseline of the window makes the drop', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(1), range(0, 10));

    const rows = await audits(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      basis: 'window',
      previousCount: 100,
      missingCount: 90,
      anchorAt: null,
    });
  });

  it('does not flag versions updated three tenths at a time, beyond the window: the names stay', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 20));
    await submit(fx, at(8), [...range(0, 6, '2.0.0'), ...range(6, 20)]);
    await submit(fx, at(16), [...range(0, 12, '2.0.0'), ...range(12, 20)]);
    await submit(fx, at(24), range(0, 20, '2.0.0'));

    expect(await audits(fx)).toHaveLength(0);
    const h = await head(fx);
    expect(h.anchorAt).toEqual(T0); // never told, so never moved
  });

  it('moves neither the head nor the anchor for a submission that arrives out of order', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    const first = await head(fx);
    await submit(fx, at(16), range(0, 100));
    await submit(fx, at(8), range(0, 10)); // older than the head: a drop is recorded, but nothing moves

    const h = await head(fx);
    expect(h.lastSeenAt).toEqual(at(16));
    expect(h.anchorSetId).toBe(first.anchorSetId);
    expect(h.anchorAt).toEqual(T0);
  });

  it('anchors a lost anchor again to the oldest set the ref still has, compares it in the same submission, and counts it', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 51));
    const oldest = await db.dependencySnapshot.findFirstOrThrow({
      where: { projectId: fx.projectId, ref: 'main' },
      orderBy: { createdAt: 'asc' },
    });
    // What ON DELETE SET NULL leaves when the anchor set is deleted
    await db.projectRefHead.update({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      data: { anchorSetId: null },
    });
    const before = await lostCount();

    await submit(fx, at(16), range(0, 26));

    expect(await lostCount()).toBe(before + 1);
    const rows = await audits(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      basis: 'anchor',
      previousCount: 100,
      missingCount: 74,
      anchorAt: oldest.createdAt.toISOString(),
    });
  });

  it('writes the set it anchored to again when a lost anchor makes no drop', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 100));
    const oldest = await db.dependencySnapshot.findFirstOrThrow({
      where: { projectId: fx.projectId, ref: 'main' },
      orderBy: { createdAt: 'asc' },
    });
    await db.projectRefHead.update({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      data: { anchorSetId: null },
    });
    const before = await lostCount();

    await submit(fx, at(16), range(0, 90));

    expect(await lostCount()).toBe(before + 1);
    expect(await audits(fx)).toHaveLength(0);
    const h = await head(fx);
    expect(h.anchorSetId).toBe(oldest.componentSetId);
    expect(h.anchorAt).toEqual(oldest.createdAt);
  });

  it('anchors a head from before J2 (both columns null) the same way, without counting it as lost', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 51));
    await db.projectRefHead.update({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      data: { anchorSetId: null, anchorAt: null },
    });
    const before = await lostCount();

    await submit(fx, at(16), range(0, 26));

    expect(await lostCount()).toBe(before);
    const rows = await audits(fx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      basis: 'anchor',
      missingCount: 74,
    });
  });

  it('keeps a set that is the anchor of a head though no snapshot uses it any more, and deletes one that is not', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 5));
    const newSet = () =>
      db.componentSet.create({
        data: {
          projectId: fx.projectId,
          digest: createHash('sha256').update(randomUUID()).digest('hex'),
          componentCount: 0,
          createdAt: new Date(Date.now() - 3 * DAY),
        },
      });
    const anchored = await newSet();
    const loose = await newSet();
    await db.projectRefHead.update({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      data: { anchorSetId: anchored.id },
    });

    await runRetention(db, { now: new Date() });

    expect(
      await db.componentSet.findUnique({ where: { id: anchored.id } })
    ).not.toBeNull();
    expect(
      await db.componentSet.findUnique({ where: { id: loose.id } })
    ).toBeNull();
  });
  // The suppression of SEC-1 measures its hour against the audit rows' real `createdAt`: these submissions use the real
  // clock, not T0
  const soon = (seconds: number) => new Date(Date.now() + seconds * 1000);

  it('does not move the anchor on a suppressed detection (the team was not told)', async () => {
    const fx = await newProject();
    await submit(fx, soon(0), range(0, 100));
    await submit(fx, soon(1), range(0, 10)); // told: the anchor of main moves
    await submit(fx, soon(2), range(0, 100), 'b');
    const first = await head(fx, 'b');
    await submit(fx, soon(3), range(0, 10), 'b'); // the same project, kind and scope within the hour: suppressed

    const dropped = (await audits(fx)).filter(
      r => (r.details as { kind?: string }).kind === 'components-dropped'
    );
    expect(dropped.map(r => (r.details as { notify: boolean }).notify)).toEqual(
      [true, false]
    );
    const h = await head(fx, 'b');
    expect(h.snapshotId).not.toBe(first.snapshotId); // the head moved
    expect(h.anchorSetId).toBe(first.anchorSetId); // the anchor did not
    expect(h.anchorAt).toEqual(first.anchorAt);
  });

  it('does not move the anchor on a retry of failed targets', async () => {
    const fx = await newProject();
    await submit(fx, soon(0), range(0, 100));
    await submit(fx, soon(1), range(0, 10)); // told: the anchor moves to these 10
    const told = await head(fx);
    const [row] = await audits(fx);
    await db.$executeRaw`UPDATE audit_logs SET details = details || '{"failedTargets":["u:email"]}'::jsonb WHERE id = ${row!.id}`;

    await submit(fx, soon(2), range(0, 4)); // a retry of the failed target only

    const rows = await audits(fx);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.details).toMatchObject({ notify: true, retry: true });
    const h = await head(fx);
    expect(h.anchorSetId).toBe(told.anchorSetId);
    expect(h.anchorAt).toEqual(told.anchorAt);
  });

  it('reads an anchor whose set is gone at comparison time as lost, and anchors it to the oldest set', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 60));
    const oldest = await db.dependencySnapshot.findFirstOrThrow({
      where: { projectId: fx.projectId, ref: 'main' },
      orderBy: { createdAt: 'asc' },
    });
    const current = (await head(fx)).snapshot;

    const resolved = await db.$transaction(tx =>
      resolveAnchor(tx, {
        projectId: fx.projectId,
        ref: 'main',
        snapshotId: randomUUID(),
        componentSetId: current.componentSetId,
        head: { setId: randomUUID(), at: T0 }, // a set that does not exist
      })
    );

    expect(resolved).toMatchObject({
      setId: oldest.componentSetId,
      at: oldest.createdAt,
      lost: true,
      changed: true,
      diff: { present: true, count: 100, missing: 40 },
    });
  });

  it('plans the anchor comparison without a nested loop, a merge join or a sub-plan per name', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 200));
    await submit(fx, at(1), range(50, 250));
    const sets = await db.componentSet.findMany({
      where: { projectId: fx.projectId },
      select: { id: true },
    });
    const plan = await db.$transaction(tx =>
      withHashJoin(tx, () =>
        tx.$queryRaw<Array<{ 'QUERY PLAN': unknown }>>(
          Prisma.sql`EXPLAIN (FORMAT JSON) ${anchorDiffQuery(sets[0]!.id, sets[1]!.id)}`
        )
      )
    );
    const text = JSON.stringify(plan);
    expect(text).toContain('Hash');
    expect(text).not.toContain('Nested Loop');
    expect(text).not.toContain('Merge Join');
    expect(text).not.toContain('SubPlan');
  });

  it('delivers a notice whose basis is the anchor with the anchor wording', async () => {
    const fx = await newProject();
    await submit(fx, T0, range(0, 100));
    await submit(fx, at(8), range(0, 51));
    await submit(fx, at(16), range(0, 26));
    const [row] = await audits(fx);
    sendEmail.mockClear();

    await deliverSuspicious(db, row!.id, { finalAttempt: true }).catch(
      () => undefined
    );

    const texts = sendEmail.mock.calls.map(
      c => (c[0] as { text?: string }).text ?? ''
    );
    expect(
      texts.some(t =>
        t.includes(
          `a submission missing 74 of the 100 packages the ref had on ${T0.toISOString().slice(0, 10)}`
        )
      )
    ).toBe(true);
  });
});

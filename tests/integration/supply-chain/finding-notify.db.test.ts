// @vitest-environment node
/**
 * ADR-0023 section 5 (P1-B): the notification of a compromised / vulnerable finding. Real PostgreSQL; the queue is a
 * list of jobs keyed by jobId (BullMQ ignores a second add of the same id), the worker side is called directly, SMTP is
 * a spy and Socket.IO is a recorder. No Redis is needed.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-notify.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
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
import { NextRequest } from 'next/server';
import { UnrecoverableError } from 'bullmq';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { EmailService } from '@/app/lib/services/email';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const TYPE = 'supply_chain.finding.detected';
const SINCE = '2026-01-01T00:00:00.000Z';
const HOUR = 60 * 60 * 1000;

interface FakeJob {
  name: string;
  data: { projectId?: string };
  opts: Record<string, any>;
}

describe.skipIf(!url)('finding notification (P1-B)', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let mod: {
    queue: typeof import('@/app/lib/supply-chain/notify-queue');
    delivery: typeof import('@/app/lib/supply-chain/finding-delivery');
    worker: typeof import('@/app/workers/supply-chain-notify-worker');
    check: typeof import('@/app/lib/supply-chain/check-service');
    queries: typeof import('@/app/lib/notifications/user-notification-queries');
    notifications: typeof import('@/app/lib/notifications/user-notifications');
  };
  let teamId: string;
  let owner: { id: string; email: string };
  let admin: { id: string; email: string };
  let member: { id: string; email: string };
  let leftOwner: { id: string; email: string };
  const stamp = Date.now();
  let counter = 0;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  let jobs: Map<string, FakeJob>;
  let dedup: Map<string, string>;
  let autoId = 0;
  /** The worker finished the job: its deduplication id is free again. */
  const completeJob = (job: FakeJob) => {
    const id = job.opts['deduplication']?.id;
    if (id) dedup.delete(id);
  };
  const advisoryIds: string[] = [];
  const saved = {
    enabled: process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'],
    since: process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'],
  };

  const newProject = async (name?: string) => {
    counter += 1;
    const project = await db.supplyChainProject.create({
      data: {
        teamId,
        name: name ?? `fn${counter}`,
        slug: `fn${counter}-${stamp}`,
      },
    });
    return project.id;
  };

  /** A finding with its own advisory (the summary and the id are what the notification quotes). */
  const addFinding = async (
    projectId: string,
    o: {
      malicious?: boolean;
      openedAt?: Date;
      notifiedAt?: Date | null;
      resolvedAt?: Date | null;
      summary?: string;
      name?: string;
      version?: string;
    } = {}
  ) => {
    counter += 1;
    const advisoryId = `FN-${stamp}-${counter}`;
    advisoryIds.push(advisoryId);
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        isMalicious: o.malicious ?? false,
        aliases: [],
        summary: o.summary ?? `summary of ${advisoryId}`,
        raw: {},
      },
    });
    const finding = await db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: o.name ?? `pkg-${counter}`,
        version: o.version ?? '1.0.0',
        isMalicious: o.malicious ?? false,
        openedAt: o.openedAt ?? new Date(Date.now() - 1000),
        notifiedAt: o.notifiedAt ?? null,
        resolvedAt: o.resolvedAt ?? null,
      },
    });
    return { id: finding.id, advisoryId };
  };

  const notificationsOf = (userId: string, projectId?: string) =>
    db.userNotification.findMany({
      where: {
        userId,
        type: TYPE,
        ...(projectId
          ? { dedupeKey: { startsWith: `finding-${projectId}-` } }
          : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
  const forProject = async (projectId: string) =>
    (
      await db.userNotification.findMany({
        where: {
          type: TYPE,
          dedupeKey: { startsWith: `finding-${projectId}-` },
        },
        orderBy: { createdAt: 'asc' },
      })
    ).map(n => ({ ...n }));
  const notifiedAt = async (id: string) =>
    (await db.projectFinding.findUniqueOrThrow({ where: { id } })).notifiedAt;
  const deliver = (
    projectId: string,
    o: { finalAttempt?: boolean; now?: Date } = {}
  ) =>
    mod.delivery.deliverFindings(db, projectId, {
      finalAttempt: o.finalAttempt ?? false,
      ...(o.now ? { now: o.now } : {}),
    });
  const metric = async (labels: Record<string, string>) =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_supply_chain_finding_notifications_total')!
        .get()
    ).values.find(v =>
      Object.entries(labels).every(([k, val]) => v.labels[k] === val)
    )?.value ?? 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const team = await db.team.create({
      data: { name: `fn-${stamp}`, slug: `fn-${stamp}` },
    });
    teamId = team.id;
    const user = (label: string, emailVerified = true) =>
      db.user.create({
        data: {
          email: `${label}-${stamp}@example.test`,
          passwordHash: 'x',
          name: label,
          emailVerified,
        },
        select: { id: true, email: true },
      });
    owner = await user('owner');
    admin = await user('admin', false); // an address that is not verified: in-app only
    member = await user('member');
    leftOwner = await user('left');
    await db.teamMember.createMany({
      data: [
        { teamId, userId: owner.id, role: 'OWNER' },
        { teamId, userId: admin.id, role: 'ADMIN' },
        { teamId, userId: member.id, role: 'MEMBER' },
        { teamId, userId: leftOwner.id, role: 'OWNER', leftAt: new Date() },
      ],
    });
    ({ POST } = await import('@/app/api/ci/check/route'));
    mod = {
      queue: await import('@/app/lib/supply-chain/notify-queue'),
      delivery: await import('@/app/lib/supply-chain/finding-delivery'),
      worker: await import('@/app/workers/supply-chain-notify-worker'),
      check: await import('@/app/lib/supply-chain/check-service'),
      queries:
        await import('@/app/lib/notifications/user-notification-queries'),
      notifications: await import('@/app/lib/notifications/user-notifications'),
    };
  });

  beforeEach(() => {
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'] = 'true';
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'] = SINCE;
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
    (globalThis as { io?: unknown }).io = {
      to: () => ({ emit: () => undefined }),
    };
    jobs = new Map();
    dedup = new Map();
    autoId = 0;
    // What BullMQ 5 does that matters here: a custom jobId may not be integer-like or contain ':' (v6 rejects ':' for
    // good), and with `deduplication` (simple mode) an add is ignored while the job that holds the id has not completed
    mod.queue.setNotifyQueueForTesting({
      getJob: (async () => undefined) as never,
      add: (async (name: string, data: any, opts: any) => {
        if (opts.jobId !== undefined) {
          if (`${parseInt(opts.jobId, 10)}` === opts.jobId)
            throw new Error('Custom Id cannot be integers');
          if (String(opts.jobId).includes(':'))
            throw new Error('Custom Id cannot contain :');
        }
        const key = opts.jobId ?? `auto-${(autoId += 1)}`;
        if (opts.deduplication) {
          const id = opts.deduplication.id as string;
          if (dedup.has(id)) return;
          dedup.set(id, key);
        }
        if (!jobs.has(key)) jobs.set(key, { name, data, opts });
      }) as never,
    });
  });

  afterEach(() => {
    sendEmail.mockRestore();
    mod.queue.setNotifyQueueForTesting(null);
    delete (globalThis as { io?: unknown }).io;
    for (const [key, value] of [
      ['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', saved.enabled],
      ['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', saved.since],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    if (db) {
      await mod.check.flushSuspiciousNotifications();
      await db.team.delete({ where: { id: teamId } });
      await db.osvAdvisory.deleteMany({
        where: {
          OR: [
            { id: { in: advisoryIds } },
            { id: { startsWith: `FN-CI-${stamp}` } },
          ],
        },
      });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    }
  });

  describe('the predicate', () => {
    it('notifies what was never notified, or was notified before a reopen more than 24 hours ago; not the rest', async () => {
      const now = new Date();
      const p = await newProject();
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const fresh = await addFinding(p, { malicious: true }); // never notified
      const recentReopen = await addFinding(p, {
        malicious: true,
        openedAt: ago(1000),
        notifiedAt: ago(2 * HOUR), // notified before the reopen, but only 2 hours ago
      });
      const oldReopen = await addFinding(p, {
        malicious: true,
        openedAt: ago(1000),
        notifiedAt: ago(48 * HOUR),
      });
      const resolved = await addFinding(p, {
        malicious: true,
        resolvedAt: ago(500),
      });
      const alreadyNotified = await addFinding(p, {
        malicious: true,
        openedAt: ago(5 * HOUR),
        notifiedAt: ago(4 * HOUR), // notified after it opened
      });
      const before = await notifiedAt(alreadyNotified.id);

      await deliver(p, { now });

      const [n] = await notificationsOf(owner.id, p);
      expect(n!.body).toContain(fresh.advisoryId);
      expect(n!.body).toContain(oldReopen.advisoryId);
      expect(n!.body).not.toContain(recentReopen.advisoryId);
      expect(n!.body).not.toContain(resolved.advisoryId);
      expect(n!.body).not.toContain(alreadyNotified.advisoryId);
      expect(await notifiedAt(fresh.id)).not.toBeNull();
      expect(await notifiedAt(oldReopen.id)).not.toBeNull();
      expect(await notifiedAt(recentReopen.id)).toEqual(
        ago(2 * HOUR) // untouched
      );
      expect(await notifiedAt(resolved.id)).toBeNull();
      expect(await notifiedAt(alreadyNotified.id)).toEqual(before);
    });

    it('sends nothing the second time (the marks are set)', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      await deliver(p);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await deliver(p)).toEqual({
        status: 'none',
      });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
    });
  });

  describe('notifiedAt is conditional on the openedAt that was read', () => {
    it('does not mark a finding that was reopened while the notification was being sent', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      const other = await addFinding(p, { malicious: true });
      sendEmail.mockImplementation(async () => {
        // the reopen of P1-A: a new openedAt (the row is un-resolved and opened again)
        await db.projectFinding.update({
          where: { id: f.id },
          data: { openedAt: new Date(Date.now() + 5000) },
        });
        return { success: true };
      });

      await deliver(p);

      expect(await notifiedAt(f.id)).toBeNull(); // the next job sends it again
      expect(await notifiedAt(other.id)).not.toBeNull();
      expect(await mod.delivery.markNotified(db, [], new Date())).toBe(0);
    });

    it('does not mark a finding that was resolved during the send', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      sendEmail.mockImplementation(async () => {
        await db.projectFinding.update({
          where: { id: f.id },
          data: { resolvedAt: new Date() },
        });
        return { success: true };
      });
      await deliver(p);
      expect(await notifiedAt(f.id)).toBeNull();
    });
  });

  describe('who gets what', () => {
    it('malicious: e-mail to the verified OWNER / ADMIN, in-app to every active OWNER / ADMIN, nothing to MEMBER or who left', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      await deliver(p);

      expect(sendEmail.mock.calls.map(c => c[0].to)).toEqual([owner.email]);
      expect((await notificationsOf(owner.id, p)).length).toBe(1);
      expect((await notificationsOf(admin.id, p)).length).toBe(1);
      expect(await notificationsOf(member.id, p)).toHaveLength(0);
      expect(await notificationsOf(leftOwner.id, p)).toHaveLength(0);
      const [n] = await notificationsOf(owner.id, p);
      expect(n).toMatchObject({
        severity: 'CRITICAL',
        link: `/dashboard/projects/${p}`,
      });
      expect(n!.metadata).toMatchObject({ projectId: p });
    });

    it('vulnerable: in-app only (no e-mail), to the OWNER and ADMIN', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: false });
      await deliver(p);

      expect(sendEmail).not.toHaveBeenCalled();
      expect((await notificationsOf(owner.id, p)).length).toBe(1);
      expect((await notificationsOf(admin.id, p)).length).toBe(1);
      expect(await notificationsOf(member.id, p)).toHaveLength(0);
      expect((await notificationsOf(owner.id, p))[0]!.severity).toBe('MEDIUM');
    });

    it('a project with both sends two notifications: malicious with e-mail, vulnerable without', async () => {
      const p = await newProject();
      const m = await addFinding(p, { malicious: true });
      const v = await addFinding(p, { malicious: false });
      await deliver(p);
      const rows = await notificationsOf(owner.id, p);
      expect(rows).toHaveLength(2);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notifiedAt(m.id)).not.toBeNull();
      expect(await notifiedAt(v.id)).not.toBeNull();
    });

    it('the type is visible to an active OWNER / ADMIN only (a MEMBER, someone who left, or a stranger see nothing)', async () => {
      const p = await newProject();
      const input = (key: string) => ({
        type: mod.notifications.FINDING_NOTIFICATION_TYPE,
        severity: 'CRITICAL' as const,
        title: 't',
        body: 'b',
        link: `/dashboard/projects/${p}`,
        metadata: { projectId: p },
        dedupeKey: key,
      });
      for (const u of [owner, admin, member, leftOwner])
        await mod.notifications.saveUserNotification(
          db,
          u.id,
          input(`acc-${u.id}`)
        );
      const seen = async (id: string) =>
        (
          await mod.queries.listNotifications(db, id, {
            limit: 50,
            unreadOnly: false,
            after: null,
          })
        ).items.filter(i => i.link === `/dashboard/projects/${p}`).length;
      expect(await seen(owner.id)).toBe(1);
      expect(await seen(admin.id)).toBe(1);
      expect(await seen(member.id)).toBe(0);
      expect(await seen(leftOwner.id)).toBe(0);
      expect(await mod.queries.countUnread(db, member.id)).toBe(0);
      // an owner who demotes to MEMBER later loses sight of what was stored
      await db.teamMember.updateMany({
        where: { teamId, userId: admin.id },
        data: { role: 'MEMBER' },
      });
      expect(await seen(admin.id)).toBe(0);
      await db.teamMember.updateMany({
        where: { teamId, userId: admin.id },
        data: { role: 'ADMIN' },
      });
    });

    it('the metadata schema is strict', async () => {
      const schema =
        mod.notifications.notificationTypes[
          mod.notifications.FINDING_NOTIFICATION_TYPE
        ].schema;
      expect(schema.safeParse({ projectId: 'p' }).success).toBe(true);
      expect(
        schema.safeParse({ projectId: 'p', findingIds: ['a', 'b'] }).success
      ).toBe(true);
      expect(schema.safeParse({ projectId: 'p', extra: 1 }).success).toBe(
        false
      );
      expect(schema.safeParse({}).success).toBe(false);
    });

    it('nobody to tell (a team with no active OWNER / ADMIN): the rows are left, counted, and the sweep skips the project; a deleted project is marked', async () => {
      const team = await db.team.create({
        data: { name: `fn-empty-${stamp}`, slug: `fn-empty-${stamp}` },
      });
      const project = await db.supplyChainProject.create({
        data: { teamId: team.id, name: 'empty', slug: `empty-${stamp}` },
      });
      const f = await addFinding(project.id, { malicious: true });
      const before = await metric({
        kind: 'malicious',
        channel: 'internal',
        result: 'failed',
      });

      expect(await deliver(project.id)).toEqual({ status: 'nobody' });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await notifiedAt(f.id)).toBeNull();
      expect(
        await metric({
          kind: 'malicious',
          channel: 'internal',
          result: 'failed',
        })
      ).toBe(before + 1);
      await mod.delivery.sweepFindings(db);
      expect([...jobs.values()].map(j => j.data.projectId)).not.toContain(
        project.id
      );

      // the project is deleted: nobody will ever be told, so the rows are marked (and the sweep picks it up to do so)
      await db.supplyChainProject.update({
        where: { id: project.id },
        data: { deletedAt: new Date() },
      });
      await mod.delivery.sweepFindings(db);
      expect([...jobs.values()].map(j => j.data.projectId)).toContain(
        project.id
      );
      await deliver(project.id);
      expect(await notifiedAt(f.id)).not.toBeNull();
      await db.team.delete({ where: { id: team.id } });
    });
  });

  describe('vulnerable findings are one notification per project per hour', () => {
    it('holds the second batch back until an hour has passed, then sends all that waited', async () => {
      const p = await newProject();
      const first = await addFinding(p);
      await deliver(p);
      expect(await forProject(p)).toHaveLength(2); // owner + admin

      const second = await addFinding(p);
      const third = await addFinding(p);
      const held = await deliver(p);
      expect(held).toMatchObject({ status: 'done', vulnerable: 0, waiting: 2 });
      expect(await forProject(p)).toHaveLength(2);
      expect(await notifiedAt(second.id)).toBeNull();
      expect(await notifiedAt(first.id)).not.toBeNull();

      const later = new Date(Date.now() + HOUR + 60_000);
      await deliver(p, { now: later });
      const rows = await forProject(p);
      expect(rows).toHaveLength(4);
      const body = rows.at(-1)!.body;
      expect(body).toContain(second.advisoryId);
      expect(body).toContain(third.advisoryId);
      expect(await notifiedAt(second.id)).not.toBeNull();
    });

    it('does not hold back a malicious finding', async () => {
      const p = await newProject();
      await addFinding(p);
      await deliver(p);
      const m = await addFinding(p, { malicious: true });
      await deliver(p);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notifiedAt(m.id)).not.toBeNull();
    });

    it('a retry of the job that sent the batch is not held back by its own notifications', async () => {
      const p = await newProject();
      await addFinding(p);
      saveFailsFor(owner.id, true);
      await expect(deliver(p)).rejects.toThrow('not delivered');
      saveFailsFor(owner.id, false);
      await deliver(p); // same jobId: the admin already has it (skipped), the owner gets it now
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
      expect(await notificationsOf(admin.id, p)).toHaveLength(1);
    });
  });

  // A failing save for one user (the user's in-app target is not reached)
  const failing = new Set<string>();
  const saveFailsFor = (userId: string, on: boolean) => {
    if (on) failing.add(userId);
    else failing.delete(userId);
  };
  beforeEach(async () => {
    failing.clear();
    const notifications =
      await import('@/app/lib/notifications/user-notifications');
    const real = notifications.saveUserNotification;
    vi.spyOn(notifications, 'saveUserNotification').mockImplementation(
      (database, userId, input) =>
        failing.has(userId)
          ? Promise.reject(new Error('db blip'))
          : real(database, userId, input)
    );
  });
  afterEach(() => vi.restoreAllMocks());

  describe('at-least-once, without a second copy per destination', () => {
    it('a retry sends only to the destinations that were not reached', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      saveFailsFor(admin.id, true);

      await expect(deliver(p)).rejects.toThrow('not delivered');
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notifiedAt(f.id)).toBeNull(); // not all reached: the job is retried

      saveFailsFor(admin.id, false);
      await deliver(p); // the same jobId, the next attempt
      expect(sendEmail).toHaveBeenCalledTimes(1); // the owner is not mailed again
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
      expect(await notificationsOf(admin.id, p)).toHaveLength(1);
      expect(await notifiedAt(f.id)).not.toBeNull();
    });

    it('an e-mail that fails is retried before the in-app row is saved; on the last attempt the in-app one is saved anyway', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      sendEmail.mockResolvedValue({ success: false, error: 'smtp down' });

      await expect(deliver(p)).rejects.toThrow('not delivered');
      expect(await notificationsOf(owner.id, p)).toHaveLength(0);
      expect(
        await metric({ channel: 'email', result: 'failed' })
      ).toBeGreaterThan(0);

      await deliver(p, { finalAttempt: true }); // no more attempts: tell in-app rather than nobody
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
    });

    it('counts what it delivers (metric by kind, channel and result)', async () => {
      const before = await metric({
        kind: 'malicious',
        channel: 'in_app',
        result: 'delivered',
      });
      const p = await newProject();
      await addFinding(p, { malicious: true });
      await deliver(p);
      expect(
        await metric({
          kind: 'malicious',
          channel: 'in_app',
          result: 'delivered',
        })
      ).toBe(before + 2);
    });
  });

  describe('the boundary time and the switch', () => {
    it('does not notify a finding opened before SUPPLY_CHAIN_FINDING_NOTIFY_SINCE, and does at the boundary', async () => {
      const p = await newProject();
      const since = new Date(SINCE);
      const old = await addFinding(p, {
        malicious: true,
        openedAt: new Date(since.getTime() - 1),
      });
      const exact = await addFinding(p, { malicious: true, openedAt: since });
      await deliver(p);
      const [n] = await notificationsOf(owner.id, p);
      expect(n!.body).toContain(exact.advisoryId);
      expect(n!.body).not.toContain(old.advisoryId);
      expect(await notifiedAt(old.id)).toBeNull();
    });

    it('a reopened old finding (a new openedAt after the boundary) is notified', async () => {
      const p = await newProject();
      const f = await addFinding(p, {
        malicious: true,
        openedAt: new Date(),
        notifiedAt: new Date(Date.parse(SINCE) - 30 * 24 * HOUR),
      });
      await deliver(p);
      expect(await notifiedAt(f.id)).not.toBeNull();
    });

    it('with the switch off nothing is read, sent, queued or marked', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'] = 'false';

      expect(await deliver(p)).toEqual({ status: 'disabled' });
      expect(await mod.queue.enqueueFindingNotify(p)).toBe(false);
      expect(await mod.delivery.sweepFindings(db)).toBe(0);
      expect(jobs.size).toBe(0);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await notifiedAt(f.id)).toBeNull();
      expect(await notificationsOf(owner.id, p)).toHaveLength(0);
    });

    it('fails closed when the boundary is unset or invalid, even with the switch on', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      for (const since of [
        undefined,
        '',
        'yesterday',
        '2026',
        '2026-13-45T00:00:00Z',
      ]) {
        if (since === undefined)
          delete process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'];
        else process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'] = since;
        expect(await deliver(p)).toEqual({ status: 'disabled' });
        expect(await mod.delivery.sweepFindings(db)).toBe(0);
      }
      expect(sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('the queue', () => {
    it('enqueueFindingNotify adds `finding-deliver` with only the project id, a deduplication id and a lower priority', async () => {
      const p = await newProject();
      expect(await mod.queue.enqueueFindingNotify(p)).toBe(true);
      expect(await mod.queue.enqueueFindingNotify(p)).toBe(true); // a job of the project is pending: the same job
      expect(jobs.size).toBe(1);
      const [job] = [...jobs.values()];
      expect(job!.name).toBe('finding-deliver');
      expect(job!.data).toEqual({ projectId: p });
      expect(job!.opts['jobId']).toBeUndefined(); // no custom id (BullMQ v6 rejects ':')
      expect(job!.opts['deduplication']).toEqual({ id: `finding-${p}` });
      expect(job!.opts['priority']).toBe(mod.queue.FINDING_JOB_PRIORITY);
      expect(job!.opts['priority']).toBeGreaterThan(0); // suspicious-deliver has none (0, the highest)
    });

    it('a signal after the job completed is a new job at once (no window)', async () => {
      const p = await newProject();
      await mod.queue.enqueueFindingNotify(p);
      completeJob([...jobs.values()][0]!);
      await mod.queue.enqueueFindingNotify(p);
      expect(jobs.size).toBe(2);
    });

    it('the fake queue refuses a custom jobId with a colon, as BullMQ does', async () => {
      await expect(
        mod.queue.addNotifyJob('a:b') // the audit-id path: ids are uuids, never with a colon
      ).rejects.toThrow('cannot contain');
    });

    it('a failure to add never throws and is counted', async () => {
      const before = await metric({ channel: 'queue', result: 'failed' });
      const ok = await mod.queue.enqueueFindingNotify(
        'p',
        {
          add: (async () => {
            throw new Error('redis down');
          }) as never,
        },
        new Date()
      );
      expect(ok).toBe(false);
      expect(await metric({ channel: 'queue', result: 'failed' })).toBe(
        before + 1
      );
    });

    it('the sweep adds a job for each project with a matching row, and for no other', async () => {
      const waiting = await newProject();
      const done = await newProject();
      const resolved = await newProject();
      const old = await newProject();
      await addFinding(waiting, { malicious: true });
      await addFinding(done, { notifiedAt: new Date() });
      await addFinding(resolved, { resolvedAt: new Date() });
      await addFinding(old, { openedAt: new Date(Date.parse(SINCE) - HOUR) });

      await mod.delivery.sweepFindings(db);

      const queued = [...jobs.values()].map(j => j.data.projectId);
      expect(queued).toContain(waiting);
      expect(queued).not.toContain(done);
      expect(queued).not.toContain(resolved);
      expect(queued).not.toContain(old);
    });

    it('the worker runs `finding-deliver` and fails an unknown job name or a job without a project id for good', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      const run = (name: string, data: unknown) =>
        mod.worker.processNotifyJob({
          name,
          data: data as never,
          attemptsMade: 0,
          opts: { attempts: 5 },
        });

      await expect(
        run('finding-deliverr', { projectId: p })
      ).rejects.toBeInstanceOf(UnrecoverableError);
      for (const data of [
        {},
        { projectId: '' },
        { projectId: 7 },
        { projectId: 'x'.repeat(65) },
      ])
        await expect(run('finding-deliver', data)).rejects.toBeInstanceOf(
          UnrecoverableError
        );
      expect(await notifiedAt(f.id)).toBeNull();

      await run('finding-deliver', { projectId: p });
      expect(await notifiedAt(f.id)).not.toBeNull();
    });
  });

  describe('what comes from OSV is not trusted', () => {
    it('strips CR / LF and control characters, bounds the length and escapes the HTML part', async () => {
      const p = await newProject('proj\r\nBcc: evil@example.test');
      await addFinding(p, {
        malicious: true,
        summary: `bad\r\nSubject: spoof\u0007 <script>alert(1)</script> ${'x'.repeat(5000)}`,
        name: `evil\r\nname\u202e${'n'.repeat(500)}`,
        version: '1.0.0\n',
      });
      await deliver(p);

      const mail = sendEmail.mock.calls[0]![0];
      expect(mail.subject).not.toMatch(/[\r\n\u0000]/);
      expect(mail.subject).toContain('Bcc: evil@example.test'); // text, on one line
      expect(mail.text).not.toMatch(/\r|\u0000|\u0007|\u202e/);
      expect(mail.text.split('\n').every((l: string) => l.length < 700)).toBe(
        true
      );
      expect(mail.html).not.toContain('<script>');
      expect(mail.html).toContain('&lt;script&gt;');

      const [n] = await notificationsOf(owner.id, p);
      for (const text of [n!.title, n!.body]) {
        expect(text).not.toMatch(/\r|\u0000|\u0007|\u202e/);
      }
      expect(n!.title).not.toContain('\n');
      expect(n!.body.length).toBeLessThanOrEqual(mod.notifications.BODY_MAX);
      expect(Array.from(n!.title).length).toBeLessThanOrEqual(
        mod.notifications.TITLE_MAX
      );
    });

    it('lists at most 10 findings and says how many more', async () => {
      const p = await newProject();
      for (let i = 0; i < 13; i += 1) await addFinding(p, { malicious: true });
      await deliver(p);
      const [n] = await notificationsOf(owner.id, p);
      expect(n!.body).toContain('Found 13 ');
      expect(n!.body).toContain('and 3 more');
      expect(n!.body.split('\n').filter(l => l.startsWith('- '))).toHaveLength(
        10
      );
      expect((n!.metadata as { findingIds: string[] }).findingIds).toHaveLength(
        13 > 20 ? 20 : 13
      );
    });
  });

  describe('review fixes', () => {
    it('201 or more waiting vulnerable findings do not hide a new malicious one', async () => {
      const p = await newProject();
      await addFinding(p); // the vulnerable batch that was just sent: the hour's notification is used
      await deliver(p);
      const waiting = 205;
      const ids = Array.from(
        { length: waiting },
        (_, i) => `FN-${stamp}-bulk-${i}`
      );
      advisoryIds.push(...ids);
      await db.osvAdvisory.createMany({
        data: ids.map(id => ({
          id,
          modified: new Date(),
          isMalicious: false,
          aliases: [],
          raw: {},
        })),
      });
      await db.projectFinding.createMany({
        data: ids.map((id, i) => ({
          projectId: p,
          advisoryId: id,
          ecosystem: 'npm',
          name: `bulk-${i}`,
          version: '1.0.0',
          isMalicious: false,
          openedAt: new Date(Date.now() - 10_000 - i),
        })),
      });
      const fresh = await addFinding(p, { malicious: true }); // the newest row of all

      const outcome = await deliver(p);

      expect(outcome).toMatchObject({
        status: 'done',
        malicious: 1,
        waiting: 199,
      });
      expect(await notifiedAt(fresh.id)).not.toBeNull();
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const bodies = (await notificationsOf(owner.id, p)).map(n => n.body);
      expect(bodies.some(b => b.includes(fresh.advisoryId))).toBe(true);
    });

    it('a second job for the same set sends nothing to a destination that already has it', async () => {
      const p = await newProject();
      const f = await addFinding(p, { malicious: true });
      saveFailsFor(admin.id, true);
      await expect(deliver(p)).rejects.toThrow('not delivered'); // job 1: the owner got it, the admin did not
      saveFailsFor(admin.id, false);

      await deliver(p); // job 2 (another job, not a retry of job 1)

      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
      expect(await notificationsOf(admin.id, p)).toHaveLength(1);
      expect(await notifiedAt(f.id)).not.toBeNull();
    });

    it('two runs for one project do not overlap: the second fails as busy and is retried', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${mod.delivery.findingLockName(p)}, 0))`;
        await expect(deliver(p)).rejects.toBeInstanceOf(
          mod.delivery.FindingDeliveryBusy
        );
        expect(sendEmail).not.toHaveBeenCalled();
      });
      await deliver(p); // the lock is free again
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it('mails at most 3 malicious batches per project per hour; the rest is in-app only', async () => {
      const p = await newProject();
      for (let i = 0; i < 5; i += 1) {
        await addFinding(p, { malicious: true });
        await deliver(p);
      }
      expect(sendEmail).toHaveBeenCalledTimes(3);
      expect(await notificationsOf(owner.id, p)).toHaveLength(5);
      // an hour later the cap is free again
      await addFinding(p, { malicious: true });
      await deliver(p, { now: new Date(Date.now() + HOUR + 60_000) });
      expect(sendEmail).toHaveBeenCalledTimes(4);
    });

    it('writes down an e-mail that failed on the last attempt (audit row, gauge) and still tells in-app', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      sendEmail.mockResolvedValue({ success: false, error: 'smtp down' });

      await deliver(p, { finalAttempt: true });

      const audit = await db.auditLog.findMany({
        where: {
          action: mod.delivery.FINDING_EMAIL_FAILED_ACTION,
          resourceId: p,
        },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]!.details).toMatchObject({
        projectId: p,
        recipientId: owner.id,
      });
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);

      const metrics = await import('@/app/lib/supply-chain/metrics');
      await metrics.refreshNotificationMetrics(db);
      const gauge = (
        await metricsRegistry
          .getSingleMetric('ceviora_supply_chain_notifications_undelivered')!
          .get()
      ).values.find(v => v.labels['state'] === 'finding_email_failed');
      expect(gauge!.value).toBeGreaterThanOrEqual(1);
    });

    it('an in-app save that fails after the e-mail was sent leaves no row: the retry mails that user again (at-least-once)', async () => {
      const p = await newProject();
      await addFinding(p, { malicious: true });
      saveFailsFor(owner.id, true);
      await expect(deliver(p)).rejects.toThrow('not delivered');
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await notificationsOf(owner.id, p)).toHaveLength(0);

      saveFailsFor(owner.id, false);
      await deliver(p);
      expect(sendEmail).toHaveBeenCalledTimes(2); // the owner again; the admin (unverified, in-app) has its row
      expect(sendEmail.mock.calls.map(c => c[0].to)).toEqual([
        owner.email,
        owner.email,
      ]);
      expect(await notificationsOf(owner.id, p)).toHaveLength(1);
    });

    it('the e-mail version is cut to [0-9A-Za-z.+-] and short', async () => {
      const p = await newProject();
      await addFinding(p, {
        malicious: true,
        version: `1.0.0-rc.1+build<img src=x>\r\nBcc: a@b ${'9'.repeat(100)}`,
      });
      await deliver(p);
      const text: string = sendEmail.mock.calls[0]![0].text;
      const line = text.split('\n').find(l => l.startsWith('- '))!;
      const version = line.slice(line.indexOf('@') + 1, line.indexOf(' ('));
      expect(version).toMatch(/^[0-9A-Za-z.+?-]+$/);
      expect(version.length).toBeLessThanOrEqual(40);
    });

    it('the sweep takes malicious projects first, then the oldest', async () => {
      const vulnerableOld = await newProject();
      const maliciousNew = await newProject();
      await addFinding(vulnerableOld, {
        openedAt: new Date(Date.now() - 5 * HOUR),
      });
      await addFinding(maliciousNew, { malicious: true });
      await mod.delivery.sweepFindings(db);
      const order = [...jobs.values()].map(j => j.data.projectId);
      expect(order.indexOf(maliciousNew)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(maliciousNew)).toBeLessThan(
        order.indexOf(vulnerableOld)
      );
    });
  });

  describe('the CI check path', () => {
    const MAL = `FN-CI-${stamp}-mal`;
    const VUL = `FN-CI-${stamp}-vul`;
    const pkgMal = `fn-mal-${stamp}`;
    const pkgVul = `fn-vul-${stamp}`;

    beforeAll(async () => {
      for (const [id, malicious, name] of [
        [MAL, true, pkgMal],
        [VUL, false, pkgVul],
      ] as const)
        await db.osvAdvisory.create({
          data: {
            id,
            modified: new Date(),
            isMalicious: malicious,
            aliases: [],
            raw: {},
            versions: {
              create: [{ ecosystem: 'npm', name, version: '1.0.0' }],
            },
          },
        });
      await db.osvSyncRun.create({
        data: {
          ecosystem: 'npm',
          status: 'succeeded',
          startedAt: new Date(),
          finishedAt: new Date(),
          rematchedAt: new Date(),
        },
      });
    });

    const newCiProject = async () => {
      const projectId = await newProject();
      const t = generateProjectToken();
      await db.projectToken.create({
        data: {
          projectId,
          name: 'ci',
          prefix: t.prefix,
          tokenHash: t.tokenHash,
          scopes: ['check:submit'],
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      return { projectId, token: t.token };
    };
    const check = async (
      fx: { token: string },
      packages: string[]
    ): Promise<void> => {
      ciRateLimit.reset();
      const response = await POST(
        new NextRequest('http://localhost:33000/api/ci/check', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ceviora-client-ip': '198.51.100.11',
            authorization: `Bearer ${fx.token}`,
          },
          body: JSON.stringify({
            ref: 'main',
            lockfileKind: 'pnpm-lock',
            components: packages.map(name => ({
              ecosystem: 'npm',
              name,
              version: '1.0.0',
              direct: true,
              dev: false,
            })),
          }),
        })
      );
      expect(response.status).toBe(200);
      await mod.check.flushSuspiciousNotifications();
    };

    it('creates a malicious finding un-notified and a vulnerable one already notified, then queues the notification', async () => {
      const fx = await newCiProject();
      await check(fx, [pkgMal, pkgVul]);

      const rows = await db.projectFinding.findMany({
        where: { projectId: fx.projectId },
      });
      const mal = rows.find(r => r.advisoryId === MAL)!;
      const vul = rows.find(r => r.advisoryId === VUL)!;
      expect(mal.notifiedAt).toBeNull();
      expect(vul.notifiedAt).not.toBeNull();
      expect(Math.abs(vul.notifiedAt!.getTime() - Date.now())).toBeLessThan(
        60_000
      );
      expect([...jobs.values()].map(j => j.data.projectId)).toEqual([
        fx.projectId,
      ]);

      // the job then sends the malicious one only: the vulnerable one was told by the response
      const [job] = [...jobs.values()];
      await mod.worker.processNotifyJob({
        name: job!.name,
        data: job!.data as never,
        attemptsMade: 0,
        opts: job!.opts as never,
      });
      const [n] = await notificationsOf(owner.id, fx.projectId);
      expect(n!.body).toContain(MAL);
      expect(n!.body).not.toContain(VUL);
    });

    it('a vulnerable finding made by the CI check is not told again a day later (openedAt and notifiedAt share the clock)', async () => {
      const fx = await newCiProject();
      await check(fx, [pkgVul]);
      const [row] = await db.projectFinding.findMany({
        where: { projectId: fx.projectId },
      });
      expect(row!.notifiedAt!.getTime()).toBe(row!.openedAt.getTime());

      const later = new Date(Date.now() + 25 * HOUR);
      expect(await deliver(fx.projectId, { now: later })).toEqual({
        status: 'none',
      });
      expect(await notificationsOf(owner.id, fx.projectId)).toHaveLength(0);
      expect(jobs.size).toBe(0); // a new vulnerable finding is told by the response: no job
    });

    it('queues a job only after the findings are committed, and only for a malicious or a reopened finding', async () => {
      const fx = await newCiProject();
      const seen: number[] = [];
      mod.queue.setNotifyQueueForTesting({
        add: (async (name: string, data: any, opts: any) => {
          // what the worker would read at this moment: the rows must be there already
          seen.push(
            await db.projectFinding.count({
              where: { projectId: data.projectId },
            })
          );
          jobs.set(`j${jobs.size}`, { name, data, opts });
        }) as never,
      });

      await check(fx, [pkgMal, pkgVul]);
      expect(jobs.size).toBe(1);
      expect(seen).toEqual([2]);

      // vulnerable only: created as notified, nothing to queue
      const only = await newCiProject();
      await check(only, [pkgVul]);
      expect(jobs.size).toBe(1);

      // the same vulnerable finding resolved, then seen again: a reopen, so a job
      await db.projectFinding.updateMany({
        where: { projectId: only.projectId },
        data: { resolvedAt: new Date() },
      });
      await check(only, [pkgVul]);
      expect(jobs.size).toBe(2);
      expect([...jobs.values()].at(-1)!.data.projectId).toBe(only.projectId);
    });

    it('notified, resolved, reopened by the CI check, and a day later told again (e-mail twice, in-app twice)', async () => {
      const fx = await newCiProject();
      const pkgClean = `fn-clean-${stamp}`;
      const mails = () =>
        sendEmail.mock.calls.filter(c => c[0].subject.includes('Compromised'));

      await check(fx, [pkgMal]); // the finding is created un-notified (malicious)
      await deliver(fx.projectId);
      expect(mails()).toHaveLength(1);
      expect(await notificationsOf(owner.id, fx.projectId)).toHaveLength(1);

      await check(fx, [pkgClean]); // the head moves: R1 resolves it
      const [resolved] = await db.projectFinding.findMany({
        where: { projectId: fx.projectId, advisoryId: MAL },
      });
      expect(resolved!.resolvedAt).not.toBeNull();

      await check(fx, [pkgMal]); // seen again: reopened by the CI path (openedAt moves, notifiedAt stays)
      const [reopened] = await db.projectFinding.findMany({
        where: { projectId: fx.projectId, advisoryId: MAL },
      });
      expect(reopened!.resolvedAt).toBeNull();
      expect(reopened!.openedAt.getTime()).toBeGreaterThan(
        reopened!.notifiedAt!.getTime()
      );

      // 25 hours later (the clock is injected; nothing is written to the row by the test)
      const later = new Date(Date.now() + 25 * HOUR);
      await deliver(fx.projectId, { now: later });

      expect(mails()).toHaveLength(2);
      expect(await notificationsOf(owner.id, fx.projectId)).toHaveLength(2);
      expect(await notificationsOf(admin.id, fx.projectId)).toHaveLength(2);
    });

    it('newFindingRows: the rows a submission creates', () => {
      const now = new Date('2026-11-12T00:00:00Z');
      const rows = mod.check.newFindingRows(
        'p',
        [
          {
            advisoryId: 'a',
            ecosystem: 'npm',
            name: 'x',
            version: '1',
            isMalicious: true,
          },
          {
            advisoryId: 'b',
            ecosystem: 'npm',
            name: 'y',
            version: '2',
            isMalicious: false,
          },
        ] as never,
        now
      );
      expect(rows.map(r => r.notifiedAt)).toEqual([null, now]);
      expect(rows.map(r => r.openedAt)).toEqual([now, now]);
    });
  });

  describe('the mark is never earlier than openedAt (worker and web clocks differ)', () => {
    it('markNotified sets GREATEST(now, openedAt): a worker clock that is behind leaves no notifiedAt < openedAt', async () => {
      const p = await newProject();
      const ahead = new Date(Date.now() + 2 * HOUR); // written by a clock that is ahead of this worker
      const f = await addFinding(p, { malicious: true, openedAt: ahead });
      const row = {
        id: f.id,
        openedAt: ahead,
      } as import('@/app/lib/supply-chain/finding-delivery').FindingRow;

      expect(await mod.delivery.markNotified(db, [row], new Date())).toBe(1);

      expect((await notifiedAt(f.id))!.getTime()).toBe(ahead.getTime());
      // so it is not "notified before the reopen": a day later nothing is sent again
      expect(
        await deliver(p, { now: new Date(ahead.getTime() + 25 * HOUR) })
      ).toEqual({ status: 'none' });
    });
  });

  describe('the re-match signals the notification after its commit', () => {
    const FUTURE = () => new Date(Date.now() + 3 * HOUR);

    /** A project whose head holds `pkg@1.0.0`, an advisory that names it, and a finished sync run. */
    const setup = async (pkg: string, malicious: boolean) => {
      const p = await newProject();
      const at = FUTURE(); // in the future: only this run's advisory is "changed by the run"
      const set = await db.componentSet.create({
        data: {
          projectId: p,
          digest: `${stamp}-${pkg}`,
          componentCount: 1,
          components: {
            createMany: {
              data: [{ ecosystem: 'npm', name: pkg, version: '1.0.0' }],
            },
          },
        },
      });
      const snapshot = await db.dependencySnapshot.create({
        data: {
          projectId: p,
          componentSetId: set.id,
          ref: 'main',
          lockfileKind: 'pnpm-lock',
        },
      });
      await db.projectRefHead.create({
        data: { projectId: p, ref: 'main', snapshotId: snapshot.id },
      });
      const advisory = `FN-RM-${stamp}-${pkg}`;
      advisoryIds.push(advisory);
      await db.osvAdvisory.create({
        data: {
          id: advisory,
          modified: at,
          syncedAt: at,
          isMalicious: malicious,
          aliases: [],
          raw: {},
          versions: {
            create: [{ ecosystem: 'npm', name: pkg, version: '1.0.0' }],
          },
        },
      });
      const run = await db.osvSyncRun.create({
        data: {
          ecosystem: 'rematch-fn',
          status: 'succeeded',
          startedAt: at,
          finishedAt: at,
        },
      });
      return { projectId: p, runId: run.id, advisory };
    };

    it('queues a job for a project that got a new finding, after the rows are committed; none for a project without a change', async () => {
      const { rematchRun } = await import('@/app/lib/supply-chain/rematch');
      const withFinding = await setup(`rm-a-${stamp}`, true);
      const seen: number[] = [];
      mod.queue.setNotifyQueueForTesting({
        add: (async (name: string, data: any, opts: any) => {
          seen.push(
            await db.projectFinding.count({
              where: { projectId: data.projectId },
            })
          );
          jobs.set(`j${jobs.size}`, { name, data, opts });
        }) as never,
      });

      const result = await rematchRun(db, withFinding.runId);

      expect(result.opened).toBeGreaterThanOrEqual(1);
      expect([...jobs.values()].map(j => j.data.projectId)).toContain(
        withFinding.projectId
      );
      expect(seen.every(n => n >= 1)).toBe(true);
      // and what the job delivers is that finding (written by the re-match: notifiedAt null)
      const out = await deliver(withFinding.projectId);
      expect(out).toMatchObject({ status: 'done', malicious: 1 });
    });

    it('a signal that fails does not stop the re-match (the run is marked re-matched)', async () => {
      const { rematchRun } = await import('@/app/lib/supply-chain/rematch');
      const s = await setup(`rm-b-${stamp}`, true);
      mod.queue.setNotifyQueueForTesting({
        add: (async () => {
          throw new Error('redis down');
        }) as never,
      });

      const result = await rematchRun(db, s.runId);

      expect(result.outcome).toBe('rematched');
      expect(result.opened).toBeGreaterThanOrEqual(1);
      const run = await db.osvSyncRun.findUniqueOrThrow({
        where: { id: s.runId },
      });
      expect(run.rematchedAt).not.toBeNull();
      // the sweep makes up for it: the row waits un-notified
      const [f] = await db.projectFinding.findMany({
        where: { projectId: s.projectId },
      });
      expect(f!.notifiedAt).toBeNull();
    });

    it('notified, resolved, reopened by a second re-match: not told within 24 hours, told again after', async () => {
      const { rematchRun } = await import('@/app/lib/supply-chain/rematch');
      const pkg = `rm-c-${stamp}`;
      const s = await setup(pkg, true);
      const mails = () =>
        sendEmail.mock.calls.filter(c => c[0].subject.includes('Compromised'));

      // 1. the first re-match creates the finding; the job tells the team
      expect((await rematchRun(db, s.runId)).opened).toBe(1);
      await deliver(s.projectId);
      expect(mails()).toHaveLength(1);

      // 2. resolved
      await db.projectFinding.updateMany({
        where: { projectId: s.projectId },
        data: { resolvedAt: new Date() },
      });

      // 3. the advisory is stored again by a later sync run
      await new Promise(resolve => setTimeout(resolve, 20));
      const later = new Date(Date.now() + 4 * HOUR);
      await db.osvAdvisory.update({
        where: { id: s.advisory },
        data: { syncedAt: later, modified: later },
      });
      const run2 = await db.osvSyncRun.create({
        data: {
          ecosystem: 'rematch-fn',
          status: 'succeeded',
          startedAt: later,
          finishedAt: later,
        },
      });

      // 4. the second re-match reopens it (openedAt moves, notifiedAt stays)
      const second = await rematchRun(db, run2.id);
      expect(second.reopened).toBe(1);
      const [row] = await db.projectFinding.findMany({
        where: { projectId: s.projectId },
      });
      expect(row!.resolvedAt).toBeNull();
      expect(row!.openedAt.getTime()).toBeGreaterThan(
        row!.notifiedAt!.getTime()
      );

      // 5. two hours on: told less than 24 hours ago, so nothing
      expect(
        await deliver(s.projectId, { now: new Date(Date.now() + 2 * HOUR) })
      ).toEqual({
        status: 'none',
      });
      expect(mails()).toHaveLength(1);

      // 6. 25 hours on: the second notification
      await deliver(s.projectId, { now: new Date(Date.now() + 25 * HOUR) });
      expect(mails()).toHaveLength(2);
      expect(await notificationsOf(owner.id, s.projectId)).toHaveLength(2);
    });
  });
});

// @vitest-environment node
/**
 * PTL-2' (ADR-0023): the suspicious-submission notification goes through the `supply-chain-notify` queue. Real
 * PostgreSQL. The queue is replaced by a list of jobs keyed by jobId (BullMQ ignores a second add of the same id) and
 * the worker side is called directly with the attempt number, so no Redis is needed; the one test that wants Redis to
 * be unreachable uses the real queue pointed at a closed port. SMTP and Socket.IO are spies on the real objects.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t REDIS_URL=redis://127.0.0.1:1 pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/suspicious-notify.db.test.ts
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
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import * as userNotifications from '@/app/lib/notifications/user-notifications';
import { EmailService } from '@/app/lib/services/email';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ACTION = 'supply_chain.submission.suspicious';
const FAILURES = 'ceviora_supply_chain_notification_failures_total';
const UNDELIVERED = 'ceviora_supply_chain_notifications_undelivered';

interface FakeJob {
  name: string;
  data: { auditId: string };
  opts: Record<string, any>;
}

describe.skipIf(!url)('suspicious notification queue (PTL-2)', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let mod: {
    queue: typeof import('@/app/lib/supply-chain/notify-queue');
    delivery: typeof import('@/app/lib/supply-chain/suspicious-delivery');
    worker: typeof import('@/app/workers/supply-chain-notify-worker');
    metrics: typeof import('@/app/lib/supply-chain/metrics');
    check: typeof import('@/app/lib/supply-chain/check-service');
  };
  let teamId: string;
  let owner: { id: string };
  let admin: { id: string };
  let stamp: number;
  let counter = 0;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  let emitted: Array<{ room: string; payload: any }>;
  /** Users whose in-app save fails (the in-app target is then not reached). */
  let saveFails: Set<string>;
  let saveSpy: ReturnType<typeof vi.spyOn>;
  let jobs: Map<string, FakeJob>;
  let addCalls: number;
  let addFails: boolean;
  let failedJobs: Set<string>;

  const comps = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ecosystem: 'npm',
      name: `pkg-${i}`,
      version: '1.0.0',
      direct: true,
      dev: false,
    }));

  const newProject = async (inTeam = teamId) => {
    counter += 1;
    const project = await db.supplyChainProject.create({
      data: {
        teamId: inTeam,
        name: `n${counter}`,
        slug: `n${counter}-${stamp}`,
      },
    });
    const t = generateProjectToken();
    await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci-main',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { projectId: project.id, token: t.token };
  };
  type Fixture = Awaited<ReturnType<typeof newProject>>;

  const post = (fx: Fixture, ref: string, components: unknown[]) => {
    ciRateLimit.reset();
    return POST(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ceviora-client-ip': '198.51.100.10',
          authorization: `Bearer ${fx.token}`,
        },
        body: JSON.stringify({ ref, lockfileKind: 'pnpm-lock', components }),
      })
    );
  };
  /** A project whose `main` was dropped to nothing: one detection, one audit row. */
  const detect = async () => {
    const fx = await newProject();
    await post(fx, 'main', comps(40));
    expect((await post(fx, 'main', comps(0))).status).toBe(200);
    await mod.check.flushSuspiciousNotifications();
    return fx;
  };
  /** Detects again on a project that already has a head of 40. */
  const detectAgain = async (fx: Fixture) => {
    await post(fx, 'main', comps(40));
    await post(fx, 'main', comps(0));
    await mod.check.flushSuspiciousNotifications();
  };
  const rows = (fx: Fixture) =>
    db.auditLog.findMany({
      where: { action: ACTION, resourceId: fx.projectId },
      orderBy: { createdAt: 'asc' },
    });
  const details = async (fx: Fixture, index = 0) =>
    (await rows(fx))[index]!.details as Record<string, any>;
  /** What BullMQ does with a job: the attempt number tells the processor whether it is the last. */
  const run = (job: FakeJob, attempt: number) =>
    mod.worker.processNotifyJob({
      name: job.name,
      data: job.data,
      attemptsMade: attempt - 1,
      opts: job.opts as never,
    });
  const metric = async (name: string, labels: Record<string, string>) =>
    (await metricsRegistry.getSingleMetric(name)!.get()).values.find(v =>
      Object.entries(labels).every(([k, val]) => v.labels[k] === val)
    )?.value ?? 0;
  const afterGrace = () =>
    new Date(Date.now() + mod.delivery.SWEEP_GRACE_MS + 1000);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    const team = await db.team.create({
      data: { name: `ntf-${stamp}`, slug: `ntf-${stamp}` },
    });
    teamId = team.id;
    const user = (label: string) =>
      db.user.create({
        data: {
          email: `${label}-${stamp}@example.test`,
          passwordHash: 'x',
          name: label,
          emailVerified: true,
        },
      });
    owner = await user('owner');
    admin = await user('admin');
    await db.teamMember.createMany({
      data: [
        { teamId, userId: owner.id, role: 'OWNER' },
        { teamId, userId: admin.id, role: 'ADMIN' },
      ],
    });
    ({ POST } = await import('@/app/api/ci/check/route'));
    mod = {
      queue: await import('@/app/lib/supply-chain/notify-queue'),
      delivery: await import('@/app/lib/supply-chain/suspicious-delivery'),
      worker: await import('@/app/workers/supply-chain-notify-worker'),
      metrics: await import('@/app/lib/supply-chain/metrics'),
      check: await import('@/app/lib/supply-chain/check-service'),
    };
  });

  beforeEach(async () => {
    ciRateLimit.reset();
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
    emitted = [];
    saveFails = new Set();
    const realSave = userNotifications.saveUserNotification;
    saveSpy = vi
      .spyOn(userNotifications, 'saveUserNotification')
      .mockImplementation((database, userId, input) =>
        saveFails.has(userId)
          ? Promise.reject(new Error('db blip'))
          : realSave(database, userId, input)
      );
    (globalThis as { io?: unknown }).io = {
      to: (room: string) => {
        return {
          emit: (_event: string, payload: unknown) =>
            emitted.push({ room, payload }),
        };
      },
    };
    jobs = new Map();
    addCalls = 0;
    addFails = false;
    failedJobs = new Set();
    mod.queue.setNotifyQueueForTesting({
      getJob: (async (id: string) =>
        jobs.has(id)
          ? { isFailed: async () => failedJobs.has(id) }
          : undefined) as never,
      add: (async (name: string, data: { auditId: string }, opts: any) => {
        addCalls += 1;
        if (addFails) throw new Error('redis down');
        if (!jobs.has(opts.jobId)) jobs.set(opts.jobId, { name, data, opts });
      }) as never,
    });
    await db.osvSyncRun.deleteMany({});
    await db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: new Date(),
        finishedAt: new Date(),
      },
    });
  });

  afterEach(() => {
    sendEmail.mockRestore();
    saveSpy.mockRestore();
    mod.queue.setNotifyQueueForTesting(null);
    delete (globalThis as { io?: unknown }).io;
    delete process.env['SUPPLY_CHAIN_NOTIFY_QUEUE'];
  });

  afterAll(async () => {
    if (db) {
      await mod.check.flushSuspiciousNotifications();
      await db.auditLog.deleteMany({ where: { action: ACTION } });
      await db.team.delete({ where: { id: teamId } });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    }
  });

  it('detection -> job (jobId = audit id, 5 attempts, backoff, kept when failed) -> processor -> e-mail and in-app', async () => {
    const fx = await detect();
    const [row] = await rows(fx);

    expect(sendEmail).not.toHaveBeenCalled(); // nothing is sent from the request
    expect([...jobs.keys()]).toEqual([row!.id]);
    const job = jobs.get(row!.id)!;
    expect(job.data).toEqual({ auditId: row!.id });
    expect(job.opts).toMatchObject({
      jobId: row!.id,
      attempts: 5,
      backoff: { type: 'exponential' },
      removeOnFail: false,
    });

    await run(job, 1);

    expect(sendEmail.mock.calls.map(c => c[0].to).sort()).toEqual([
      `admin-${stamp}@example.test`,
      `owner-${stamp}@example.test`,
    ]);
    expect(emitted.map(e => e.room).sort()).toEqual(
      [`user:${admin.id}`, `user:${owner.id}`].sort()
    );
    expect(await details(fx)).toMatchObject({
      notify: true,
      delivered: true,
      deliveryFailed: false,
      failedTargets: [],
    });
    expect((await details(fx))['deliveredTargets']).toHaveLength(4);
  });

  it('does not process the same audit id twice (one job per id; a repeated run sends nothing)', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    await mod.queue.addNotifyJob(row!.id); // the sweep, the request again
    await mod.queue.addNotifyJob(row!.id);
    expect(jobs.size).toBe(1);

    await run(jobs.get(row!.id)!, 1);
    await run(jobs.get(row!.id)!, 1); // a duplicate delivery of the job

    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(2);
  });

  it('retries only the targets that failed, and a delivered notification then suppresses the next detections', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const job = jobs.get(row!.id)!;
    sendEmail.mockImplementation(async ({ to }) =>
      to.startsWith('admin-')
        ? { success: false, error: 'smtp' }
        : { success: true }
    );
    saveFails.add(owner.id);
    const emailFailures = await metric(FAILURES, { channel: 'email' });

    await expect(run(job, 1)).rejects.toThrow('not delivered'); // BullMQ retries it
    expect(await details(fx)).toMatchObject({
      delivered: false,
      deliveryFailed: false, // not final: the claim holds, nobody else sends it
    });
    expect((await details(fx))['failedTargets']).toBeUndefined();
    expect(await metric(FAILURES, { channel: 'email' })).toBe(
      emailFailures + 1
    );

    sendEmail.mockClear();
    emitted.length = 0;
    sendEmail.mockResolvedValue({ success: true });
    saveFails.clear();
    await run(job, 2);

    expect(sendEmail.mock.calls.map(c => c[0].to)).toEqual([
      `admin-${stamp}@example.test`,
    ]); // the owner's mail was not sent again
    expect(emitted.map(e => e.room)).toEqual([`user:${owner.id}`]);
    expect(await details(fx)).toMatchObject({ delivered: true });

    // The suppression is in force: the next detection of the same key notifies nobody
    await detectAgain(fx);
    expect(jobs.size).toBe(1);
    expect((await details(fx, 1))['notify']).toBe(false);
  });

  it('keeps the failure of the last attempt, counts it, and lets the next detection retry exactly those targets', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const job = jobs.get(row!.id)!;
    sendEmail.mockImplementation(async ({ to }) =>
      to.startsWith('admin-')
        ? { success: false, error: 'smtp' }
        : { success: true }
    );
    const before = await metric(FAILURES, { channel: 'email' });
    const attempts = job.opts['attempts'] as number;

    for (let attempt = 1; attempt < attempts; attempt++)
      await expect(run(job, attempt)).rejects.toThrow();
    expect((await details(fx))['deliveryFailed']).toBe(false);
    await expect(run(job, attempts)).rejects.toThrow(); // the job stays failed in the queue (the DLQ)

    expect(await details(fx)).toMatchObject({
      delivered: false,
      deliveryFailed: true,
      failedTargets: [`${admin.id}:email`],
    });
    expect(await metric(FAILURES, { channel: 'email' })).toBe(
      before + attempts
    );

    // Not suppressed by the notification that was not delivered: only the admin's mail is sent again
    sendEmail.mockResolvedValue({ success: true });
    sendEmail.mockClear();
    emitted.length = 0;
    await detectAgain(fx);
    const retryJob = [...jobs.values()].find(j => j.data.auditId !== row!.id)!;
    await run(retryJob, 1);
    expect(sendEmail.mock.calls.map(c => c[0].to)).toEqual([
      `admin-${stamp}@example.test`,
    ]);
    expect(emitted).toHaveLength(0); // the in-app events had been delivered
  });

  it('a failed add is recorded on the audit row; the sweep queues it again and it is delivered', async () => {
    addFails = true;
    const before = await metric(FAILURES, { channel: 'queue' });
    const fx = await detect(); // the check answered 200 (asserted in detect)

    expect(jobs.size).toBe(0);
    expect(await details(fx)).toMatchObject({
      delivered: false,
      enqueueFailed: true,
      enqueueError: 'redis down',
    });
    expect(await metric(FAILURES, { channel: 'queue' })).toBe(before + 1);

    addFails = false;
    expect(await mod.delivery.sweepUndelivered(db, undefined, new Date())).toBe(
      0
    ); // inside the grace
    expect(
      await mod.delivery.sweepUndelivered(db, undefined, afterGrace())
    ).toBeGreaterThanOrEqual(1);
    // Only a job that was newly added counts: the rows that have one are left alone
    expect(
      await mod.delivery.sweepUndelivered(db, undefined, afterGrace())
    ).toBe(0);
    const [row] = await rows(fx);
    await run(jobs.get(row!.id)!, 1);
    expect(await details(fx)).toMatchObject({ delivered: true });

    // A delivered row is not queued again
    jobs.clear();
    await mod.delivery.sweepUndelivered(db, undefined, afterGrace());
    expect(jobs.has(row!.id)).toBe(false);
  });

  it('the sweep does not pick up rows given up on or older than its horizon', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    await db.$executeRaw`UPDATE audit_logs SET details = details || '{"deliveryFailed": true}'::jsonb WHERE id = ${row!.id}`;
    jobs.clear();
    await mod.delivery.sweepUndelivered(db, undefined, afterGrace());
    expect(jobs.has(row!.id)).toBe(false);

    await db.$executeRaw`UPDATE audit_logs SET details = details || '{"deliveryFailed": false}'::jsonb WHERE id = ${row!.id}`;
    const muchLater = new Date(
      Date.now() + mod.delivery.SWEEP_HORIZON_MS + 60_000
    );
    await mod.delivery.sweepUndelivered(db, undefined, muchLater);
    expect(jobs.has(row!.id)).toBe(false);
  });

  it('with the queue switched off nothing is sent (fail-closed), it is counted, and a worker with the queue on delivers it', async () => {
    process.env['SUPPLY_CHAIN_NOTIFY_QUEUE'] = 'off';
    const before = await metric(FAILURES, { channel: 'queue' });
    const fx = await detect();

    expect(addCalls).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled(); // and not directly either
    expect(emitted).toHaveLength(0);
    expect(await details(fx)).toMatchObject({
      delivered: false,
      enqueueFailed: true,
      enqueueError: 'queue-disabled',
    });
    expect(await metric(FAILURES, { channel: 'queue' })).toBe(before + 1);

    delete process.env['SUPPLY_CHAIN_NOTIFY_QUEUE'];
    await mod.delivery.sweepUndelivered(db, undefined, afterGrace());
    const [row] = await rows(fx);
    await run(jobs.get(row!.id)!, 1);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('exposes the undelivered notifications as a gauge read from audit_logs', async () => {
    await detect(); // pending, but younger than the grace
    await mod.metrics.refreshNotificationMetrics(db);
    const young = await metric(UNDELIVERED, { state: 'pending' });
    await mod.metrics.refreshNotificationMetrics(
      db,
      new Date(Date.now() + mod.metrics.UNDELIVERED_GRACE_MS + 1000)
    );
    expect(await metric(UNDELIVERED, { state: 'pending' })).toBeGreaterThan(
      young
    ); // the new row (and earlier tests' rows) now count as late
  });

  /** A db whose `auditLog.findUnique` (or another method) throws, as when the database is down on the last attempt. */
  const failing = (path: 'auditLog.findUnique' | 'projectToken.findUnique') =>
    new Proxy(db, {
      get(target, prop, receiver) {
        const [model, method] = path.split('.') as [string, string];
        if (prop !== model) return Reflect.get(target, prop, receiver);
        return new Proxy((target as any)[model], {
          get(inner, name, r) {
            if (name === method)
              return () => Promise.reject(new Error('database down'));
            return Reflect.get(inner, name, r);
          },
        });
      },
    });

  it('a row whose job failed for good without the row being closed is closed by the sweep, and the next detection tells everyone', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    failedJobs.add(row!.id); // the last attempt failed before the processor could write anything
    const internal = await metric(FAILURES, { channel: 'internal' });

    await mod.delivery.sweepUndelivered(db, undefined, afterGrace());

    expect(await details(fx)).toMatchObject({
      delivered: false,
      deliveryFailed: true,
      failedTargets: ['*:internal'],
    });
    expect(await metric(FAILURES, { channel: 'internal' })).toBe(internal + 1);
    await mod.delivery.sweepUndelivered(db, undefined, afterGrace()); // idempotent
    expect(await metric(FAILURES, { channel: 'internal' })).toBe(internal + 1);

    sendEmail.mockClear();
    await detectAgain(fx);
    const retry = [...jobs.values()].find(j => j.data.auditId !== row!.id)!;
    await run(retry, 1);
    expect(sendEmail).toHaveBeenCalledTimes(2); // not suppressed, and everyone: the retry knows no targets
  });

  it("the worker's failed event closes the row when the last attempt could not even read it (database down), and only then", async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const job = jobs.get(row!.id)!;
    await expect(
      mod.delivery.deliverSuspicious(failing('auditLog.findUnique'), row!.id, {
        finalAttempt: true,
      })
    ).rejects.toThrow('database down');
    expect((await details(fx))['deliveryFailed']).toBe(false); // nothing could be written

    const fail = (attemptsMade: number, message = 'database down') =>
      mod.delivery.handleNotifyJobFailed(
        db,
        { name: job.name, data: job.data, attemptsMade, opts: { attempts: 5 } },
        new Error(message)
      );
    await fail(2); // still being retried
    expect((await details(fx))['deliveryFailed']).toBe(false);
    await fail(5);
    expect(await details(fx)).toMatchObject({
      deliveryFailed: true,
      failedTargets: ['*:internal'],
    });

    // A job stalled for good is final whatever its attempt count; a delivered row is never touched
    const other = await detect();
    const [otherRow] = await rows(other);
    await mod.delivery.handleNotifyJobFailed(
      db,
      {
        name: job.name,
        data: { auditId: otherRow!.id },
        attemptsMade: 1,
        opts: { attempts: 5 },
      },
      new Error('job stalled more than allowable limit')
    );
    expect((await details(other))['deliveryFailed']).toBe(true);
    const third = await detect();
    const [thirdRow] = await rows(third);
    await run(jobs.get(thirdRow!.id)!, 1);
    await mod.delivery.handleNotifyJobFailed(
      db,
      {
        name: job.name,
        data: { auditId: thirdRow!.id },
        attemptsMade: 5,
        opts: { attempts: 5 },
      },
      new Error('x')
    );
    expect(await details(third)).toMatchObject({
      delivered: true,
      deliveryFailed: false,
    });
  });

  it('closes a row that is still undelivered after the horizon as expired, counts it, and shows it in the gauge', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    await db.$executeRaw`UPDATE audit_logs SET "createdAt" = now() - interval '25 hours' WHERE id = ${row!.id}`;
    const before = await metric(FAILURES, { channel: 'expired' });

    await mod.delivery.sweepUndelivered(db, undefined, new Date());

    expect(await details(fx)).toMatchObject({
      delivered: false,
      deliveryFailed: true,
      expired: true,
      failedTargets: ['*:internal'],
    });
    expect(await metric(FAILURES, { channel: 'expired' })).toBe(before + 1);
    await mod.delivery.sweepUndelivered(db, undefined, new Date());
    expect(await metric(FAILURES, { channel: 'expired' })).toBe(before + 1);
    await mod.metrics.refreshNotificationMetrics(db);
    expect(
      await metric(UNDELIVERED, { state: 'expired' })
    ).toBeGreaterThanOrEqual(1);
  });

  it('a retry that reaches the team marks the failed row superseded, and the gauge stops counting it as failed', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const job = jobs.get(row!.id)!;
    sendEmail.mockResolvedValue({ success: false, error: 'smtp' });
    for (let attempt = 1; attempt <= 5; attempt++)
      await expect(run(job, attempt)).rejects.toThrow();
    await mod.metrics.refreshNotificationMetrics(db);
    const failedBefore = await metric(UNDELIVERED, { state: 'failed' });
    expect(failedBefore).toBeGreaterThanOrEqual(1);

    sendEmail.mockResolvedValue({ success: true });
    await detectAgain(fx);
    const retry = [...jobs.values()].find(j => j.data.auditId !== row!.id)!;
    await run(retry, 1);

    expect(await details(fx)).toMatchObject({
      deliveryFailed: true,
      superseded: true,
    });
    await mod.metrics.refreshNotificationMetrics(db);
    expect(await metric(UNDELIVERED, { state: 'failed' })).toBe(
      failedBefore - 1
    );
  });

  it('a superseded row is not delivered again by a job that runs late (a DLQ replay)', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const job = jobs.get(row!.id)!;
    sendEmail.mockResolvedValue({ success: false, error: 'smtp' });
    for (let attempt = 1; attempt <= 5; attempt++)
      await expect(run(job, attempt)).rejects.toThrow();
    sendEmail.mockResolvedValue({ success: true });
    await detectAgain(fx);
    const retry = [...jobs.values()].find(j => j.data.auditId !== row!.id)!;
    await run(retry, 1);
    expect(await details(fx)).toMatchObject({ superseded: true });

    sendEmail.mockClear();
    emitted.length = 0;
    await expect(
      mod.delivery.deliverSuspicious(db, row!.id, { finalAttempt: false })
    ).resolves.toBe('already-delivered');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('reopenForReplay puts a failed row back in flight, and leaves delivered / superseded / expired rows alone', async () => {
    const { reopenForReplay } =
      await import('@/app/lib/supply-chain/notify-replay');
    const fx = await newProject();
    const make = (extra: Record<string, unknown>) =>
      db.auditLog.create({
        data: {
          action: ACTION,
          resource: 'supply_chain_project',
          resourceId: fx.projectId,
          details: {
            projectId: fx.projectId,
            kind: 'new-ref',
            scope: 'default',
            notify: true,
            delivered: false,
            deliveryFailed: true,
            failedTargets: ['u1:email'],
            ...extra,
          },
        },
      });
    const failed = await make({});
    const superseded = await make({ superseded: true });
    const expired = await make({ expired: true });
    const delivered = await make({ delivered: true, deliveryFailed: false });

    expect(await reopenForReplay(db, failed.id)).toBe(true);
    expect(await reopenForReplay(db, superseded.id)).toBe(false);
    expect(await reopenForReplay(db, expired.id)).toBe(false);
    expect(await reopenForReplay(db, delivered.id)).toBe(false);

    const read = async (id: string) =>
      (await db.auditLog.findUniqueOrThrow({ where: { id } }))
        .details as Record<string, unknown>;
    expect(await read(failed.id)).toMatchObject({
      deliveryFailed: false,
      failedTargets: [],
      delivered: false,
    });
    expect(await read(superseded.id)).toMatchObject({ deliveryFailed: true });
    expect(await read(expired.id)).toMatchObject({ deliveryFailed: true });
    expect(await read(delivered.id)).toMatchObject({ delivered: true });
  });

  it('closes a row that cannot be read (malformed details) instead of retrying it for ever', async () => {
    const fx = await newProject();
    const bad = await db.auditLog.create({
      data: {
        action: ACTION,
        resource: 'supply_chain_project',
        resourceId: fx.projectId,
        details: {
          projectId: fx.projectId,
          kind: 'bogus',
          scope: 'default',
          notify: true,
          delivered: false,
          deliveryFailed: false,
        },
      },
    });
    const internal = await metric(FAILURES, { channel: 'internal' });

    await expect(
      mod.delivery.deliverSuspicious(db, bad.id, { finalAttempt: false })
    ).resolves.toBe('skipped');

    expect(
      (
        (await db.auditLog.findUnique({ where: { id: bad.id } }))!
          .details as any
      ).deliveryFailed
    ).toBe(true);
    expect(await metric(FAILURES, { channel: 'internal' })).toBe(internal + 1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('an internal failure on the last attempt (recipients / token lookup) closes the row for the next detection and counts', async () => {
    const fx = await detect();
    const [row] = await rows(fx);
    const internal = await metric(FAILURES, { channel: 'internal' });

    await expect(
      mod.delivery.deliverSuspicious(
        failing('projectToken.findUnique'),
        row!.id,
        {
          finalAttempt: true,
        }
      )
    ).rejects.toThrow('database down');

    expect(await details(fx)).toMatchObject({
      delivered: false,
      deliveryFailed: true,
      failedTargets: ['*:internal'],
    });
    expect(await metric(FAILURES, { channel: 'internal' })).toBe(internal + 1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('counts a notification with nobody to tell (no OWNER / ADMIN left) as a failure, and marks it delivered', async () => {
    const lone = await db.team.create({
      data: { name: `lone-${stamp}`, slug: `lone-${stamp}` },
    });
    const member = await db.user.create({
      data: {
        email: `member-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'member',
        emailVerified: true,
      },
    });
    await db.teamMember.create({
      data: { teamId: lone.id, userId: member.id, role: 'MEMBER' },
    });
    const fx = await newProject(lone.id);
    await post(fx, 'main', comps(40));
    await post(fx, 'main', comps(0));
    await mod.check.flushSuspiciousNotifications();
    const [row] = await rows(fx);
    const internal = await metric(FAILURES, { channel: 'internal' });

    await run(jobs.get(row!.id)!, 1);

    expect(await details(fx)).toMatchObject({
      delivered: true,
      nobodyToNotify: true,
    });
    expect(await metric(FAILURES, { channel: 'internal' })).toBe(internal + 1);
    expect(sendEmail).not.toHaveBeenCalled();
    await db.supplyChainProject.deleteMany({ where: { teamId: lone.id } });
    await db.teamMember.deleteMany({ where: { teamId: lone.id } });
    await db.team.delete({ where: { id: lone.id } });
  });

  it('rows written before the queue (no `delivered` key) are left to the old rules: not swept, not in the gauge, and delivered for the summary', async () => {
    const fx = await newProject();
    await post(fx, 'main', comps(40));
    const legacy = (minutesAgo: number, notify: boolean, ref: string) =>
      db.auditLog.create({
        data: {
          action: ACTION,
          resource: 'supply_chain_project',
          resourceId: fx.projectId,
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
          details: {
            projectId: fx.projectId,
            ref,
            kind: 'components-dropped',
            scope: 'default',
            notify,
            deliveryFailed: false,
          },
        },
      });
    await mod.metrics.refreshNotificationMetrics(db);
    const pendingBefore = await metric(UNDELIVERED, { state: 'pending' });
    await legacy(120, false, 'older-suppressed');
    const old = await legacy(90, true, 'old-notified');

    await mod.metrics.refreshNotificationMetrics(db);
    expect(await metric(UNDELIVERED, { state: 'pending' })).toBe(pendingBefore);
    await mod.delivery.sweepUndelivered(db, undefined, afterGrace());
    expect(jobs.has(old.id)).toBe(false);

    // The summary starts after the legacy notification (it was delivered), so the older suppressed row is not in it
    await post(fx, 'main', comps(0));
    await mod.check.flushSuspiciousNotifications();
    const latest = (await rows(fx)).at(-1)!;
    expect(latest.details).toMatchObject({ notify: true, suppressedCount: 0 });
  });

  it('answers 200 quickly when Redis is unreachable (the real queue, a closed port)', async () => {
    mod.queue.setNotifyQueueForTesting(null);
    const fx = await newProject();
    await post(fx, 'main', comps(40));

    const started = Date.now();
    const status = (await post(fx, 'main', comps(0))).status;
    const elapsed = Date.now() - started;

    expect(status).toBe(200);
    expect(elapsed).toBeLessThan(2500); // the add (3 s timeout) is not waited for
    expect(await rows(fx)).toHaveLength(1);
    await mod.check.flushSuspiciousNotifications();
    expect(await details(fx)).toMatchObject({
      delivered: false,
      enqueueFailed: true,
    });
    expect(sendEmail).not.toHaveBeenCalled();
    void mod.queue.notifyQueue.close().catch(() => undefined);
  }, 15_000);
});

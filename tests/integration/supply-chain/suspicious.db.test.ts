// @vitest-environment node
/**
 * SEC-1 (ADR-0023): a submission that drops most of what a ref had in the last 7 days, or names a ref the project has
 * never had (other than its first submission), is recorded in audit_logs in the transaction of the submission and sent
 * to the OWNER / ADMIN of the team after the commit. Real PostgreSQL; only the delivery channels (SMTP, Socket.IO) are
 * replaced, with spies on the real objects (the suite runs with `isolate: false`, so `vi.mock` would not be reliable).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/suspicious.db.test.ts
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
const BASE = 'https://ceviora.example.test';

describe.skipIf(!url)('suspicious submissions (SEC-1)', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  let flush: () => Promise<void>;
  let teamId: string;
  let owner: { id: string; email: string };
  let admin: { id: string; email: string };
  let unverified: { id: string; email: string };
  let stamp: number;
  let counter = 0;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  let emitted: Array<{ room: string; event: string; payload: any }>;
  /** Makes the save of the in-app notification fail (the in-app target is then not reached). */
  let saveFails = false;
  let saveSpy: ReturnType<typeof vi.spyOn>;

  /** `n` components; `prefix` picks which packages, so two prefixes never overlap. */
  const comps = (n: number, prefix = 'pkg') =>
    Array.from({ length: n }, (_, i) => ({
      ecosystem: 'npm',
      name: `${prefix}-${i}`,
      version: '1.0.0',
      direct: true,
      dev: false,
    }));

  /** The packages `prefix-from` .. `prefix-(to-1)`, at the given version. */
  const range = (prefix: string, from: number, to: number, version = '1.0.0') =>
    Array.from({ length: Math.max(0, to - from) }, (_, i) => ({
      ecosystem: 'npm',
      name: `${prefix}-${from + i}`,
      version,
      direct: true,
      dev: false,
    }));
  const realLeft = async (fx: Fixture, ref: string) => {
    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref } },
      include: {
        snapshot: {
          include: { componentSet: { include: { components: true } } },
        },
      },
    });
    return head.snapshot.componentSet.components.filter(c =>
      c.name.startsWith('real-')
    ).length;
  };

  /** A project with a token of its own, so that the tests do not see each other's heads and audit rows. */
  const newProject = async (inTeam = teamId) => {
    counter += 1;
    const project = await db.supplyChainProject.create({
      data: {
        teamId: inTeam,
        name: `p${counter}`,
        slug: `p${counter}-${stamp}`,
      },
    });
    const t = generateProjectToken();
    const row = await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci-main',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return {
      projectId: project.id,
      token: t.token,
      prefix: t.prefix,
      tokenId: row.id,
    };
  };
  type Fixture = Awaited<ReturnType<typeof newProject>>;

  const post = (fx: Fixture, ref: string, components: unknown[]) => {
    ciRateLimit.reset(); // 30 submissions per token per minute would stop the longer tests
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
  const send = async (fx: Fixture, ref: string, components: unknown[]) => {
    const status = (await post(fx, ref, components)).status;
    await flush();
    return status;
  };
  const audits = (fx: Fixture, kind?: string) =>
    db.auditLog.findMany({
      where: {
        action: ACTION,
        resourceId: fx.projectId,
        ...(kind ? { details: { path: ['kind'], equals: kind } } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
  const failures = async (channel: string) =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_supply_chain_notification_failures_total')!
        .get()
    ).values.find(v => v.labels['channel'] === channel)?.value ?? 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    const team = await db.team.create({
      data: { name: `sus-${stamp}`, slug: `sus-${stamp}` },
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
      });
    owner = await user('owner');
    admin = await user('admin');
    unverified = await user('unverified', false);
    const member = await user('member');
    const gone = await user('gone');
    await db.teamMember.createMany({
      data: [
        { teamId, userId: owner.id, role: 'OWNER' },
        { teamId, userId: admin.id, role: 'ADMIN' },
        { teamId, userId: unverified.id, role: 'ADMIN' },
        { teamId, userId: member.id, role: 'MEMBER' },
        { teamId, userId: gone.id, role: 'ADMIN', leftAt: new Date() },
      ],
    });
    ({ POST } = await import('@/app/api/ci/check/route'));
    ({ runCheck } = await import('@/app/lib/supply-chain/check-service'));
    const { flushSuspiciousNotifications } =
      await import('@/app/lib/supply-chain/check-service');
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    const { deliverSuspicious } =
      await import('@/app/lib/supply-chain/suspicious-delivery');
    // No Redis: the queue is a list of jobs keyed by jobId (as BullMQ does), run by the real delivery code with a
    // single attempt, so a failed delivery is final and the assertions below keep their meaning (the retries of the
    // queue itself are in suspicious-notify.db.test.ts)
    const jobs = new Map<string, string>();
    queue.setNotifyQueueForTesting({
      add: (async (_name: string, data: { auditId: string }, opts: any) => {
        jobs.set(opts.jobId, data.auditId);
      }) as never,
    });
    flush = async () => {
      await flushSuspiciousNotifications();
      for (const [jobId, auditId] of [...jobs]) {
        jobs.delete(jobId);
        await deliverSuspicious(db, auditId, { finalAttempt: true }).catch(
          () => undefined
        );
      }
    };
  });

  beforeEach(async () => {
    process.env['NEXT_PUBLIC_APP_URL'] = BASE;
    ciRateLimit.reset();
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
    emitted = [];
    saveFails = false;
    const realSave = userNotifications.saveUserNotification;
    saveSpy = vi
      .spyOn(userNotifications, 'saveUserNotification')
      .mockImplementation((database, userId, input) =>
        saveFails
          ? Promise.reject(new Error('db blip'))
          : realSave(database, userId, input)
      );
    (globalThis as { io?: unknown }).io = {
      to: (room: string) => {
        return {
          emit: (event: string, payload: unknown) =>
            emitted.push({ room, event, payload }),
        };
      },
    };
    await db.osvSyncRun.deleteMany({});
    await db.osvSyncRun.create({
      data: { ecosystem: 'npm', status: 'succeeded', finishedAt: new Date() },
    });
  });

  afterEach(() => {
    sendEmail.mockRestore();
    saveSpy.mockRestore();
    delete (globalThis as { io?: unknown }).io;
    delete process.env['NEXT_PUBLIC_APP_URL'];
  });

  afterAll(async () => {
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    queue.setNotifyQueueForTesting(null);
    if (db) {
      await flush();
      await db.auditLog.deleteMany({ where: { action: ACTION } });
      await db.team.delete({ where: { id: teamId } });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    }
  });

  it('detects a ref that lost half of its baseline; tells the verified OWNER / ADMIN by e-mail and every OWNER / ADMIN in the app', async () => {
    const fx = await newProject();
    expect(await send(fx, 'main', comps(40))).toBe(200);
    expect(await audits(fx)).toHaveLength(0);

    expect(await send(fx, 'main', comps(19))).toBe(200);

    const [row, ...rest] = await audits(fx);
    expect(rest).toHaveLength(0);
    expect(row!.resource).toBe('supply_chain_project');
    expect(row!.details).toMatchObject({
      projectId: fx.projectId,
      ref: 'main',
      kind: 'components-dropped',
      previousCount: 40,
      currentCount: 19,
      missingCount: 21,
      tokenId: fx.tokenId,
      tokenPrefix: fx.prefix,
    });
    expect(sendEmail.mock.calls.map(c => c[0].to).sort()).toEqual(
      [admin.email, owner.email].sort()
    );
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.text).toContain('40 → 19');
    expect(mail.text).toContain(`cvr_${fx.prefix}_…`);
    expect(mail.text).toContain('ci-main');
    expect(mail.text).toContain(`${BASE}/dashboard/projects/${fx.projectId}`);
    expect(mail.text).toContain('Projects → the project → Tokens');
    expect(mail.text).toContain(
      `DELETE ${BASE}/api/supply-chain/projects/${fx.projectId}/tokens/${fx.tokenId}`
    );
    expect(mail.text).not.toContain(fx.token);
    expect(emitted.map(e => e.room).sort()).toEqual(
      [`user:${admin.id}`, `user:${owner.id}`, `user:${unverified.id}`].sort()
    );
  });

  it('detects a ref shrunk step by step (100 -> 51 -> 26 -> 14 -> 0)', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(100));
    for (const n of [51, 26, 14, 0])
      expect(await send(fx, 'main', comps(n))).toBe(200);

    const rows = await audits(fx);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.details).toMatchObject({
      kind: 'components-dropped',
      previousCount: 100,
    });
    expect(sendEmail.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('detects every package swapped for others, the count unchanged', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(30));

    await send(fx, 'main', comps(30, 'made-up'));

    expect((await audits(fx))[0]!.details).toMatchObject({
      kind: 'components-dropped',
      previousCount: 30,
      currentCount: 30,
      missingCount: 30,
    });
    expect(sendEmail).toHaveBeenCalled();
  });

  it('detects an empty submission of a small project, but not a small change', async () => {
    const small = await newProject();
    await send(small, 'main', comps(10));
    await send(small, 'main', comps(0));
    expect((await audits(small))[0]!.details).toMatchObject({
      kind: 'components-dropped',
      previousCount: 10,
      currentCount: 0,
    });

    const tiny = await newProject();
    await send(tiny, 'main', comps(4));
    await send(tiny, 'main', comps(2)); // below the baseline floor: half of 4 is not a signal
    expect(await audits(tiny)).toHaveLength(0);
    await send(tiny, 'main', comps(0));
    expect(await audits(tiny)).toHaveLength(1);
  });

  it('does not flag ordinary updates', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(40));
    await send(fx, 'main', comps(40)); // the same set
    await send(fx, 'main', [...comps(28), ...comps(12, 'new')]); // 30% replaced
    await send(fx, 'main', [...comps(40), ...comps(20, 'more')]); // growth

    expect(await audits(fx)).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('detects a ref the project has never had, but not the first submission of the project', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(5));
    expect(await audits(fx)).toHaveLength(0);

    expect(await send(fx, 'feature/x', comps(5))).toBe(200);

    const [row, ...rest] = await audits(fx);
    expect(rest).toHaveLength(0);
    expect(row!.details).toMatchObject({
      kind: 'new-ref',
      ref: 'feature/x',
      previousCount: null,
      currentCount: 5,
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('records a pull-request ref, and tells the app only (no e-mail)', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(5));

    await send(fx, '123/merge', comps(5));
    await send(fx, 'refs/pull/124/merge', comps(5));

    const rows = await audits(fx);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.details).toMatchObject({
      kind: 'new-ref',
      scope: 'pull-request',
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(emitted.length).toBe(3); // one notification (3 recipients); the second PR ref is suppressed
  });

  it('never writes the plaintext token or its hash into the audit row', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(30));
    await send(fx, 'main', comps(0));
    await send(fx, 'other', comps(3));

    const rows = await audits(fx);
    expect(rows).toHaveLength(2);
    const text = JSON.stringify(rows);
    const stored = await db.projectToken.findUniqueOrThrow({
      where: { id: fx.tokenId },
    });
    expect(text).not.toContain(fx.token);
    expect(text).not.toContain(fx.token.slice(fx.token.indexOf('_', 4) + 1));
    expect(text).not.toContain(stored.tokenHash);
    expect(text).toContain(fx.prefix);
  });

  it('notifies once per project and kind within an hour, records the rest, and summarises them in the next one', async () => {
    const fx = await newProject();
    for (const ref of ['a', 'b', 'c']) await send(fx, ref, comps(10));
    sendEmail.mockClear();

    await send(fx, 'a', comps(0));
    expect(sendEmail).toHaveBeenCalledTimes(2);
    await send(fx, 'b', comps(0)); // another ref, the same kind: suppressed
    await send(fx, 'c', comps(0));
    expect(await audits(fx, 'components-dropped')).toHaveLength(3);
    expect(sendEmail).toHaveBeenCalledTimes(2);

    // An hour later the kind is notified again, and the mail says what was suppressed
    for (const [i, ref] of ['a', 'b', 'c'].entries())
      await db.auditLog.updateMany({
        where: {
          action: ACTION,
          resourceId: fx.projectId,
          details: { path: ['ref'], equals: ref },
        },
        data: { createdAt: new Date(Date.now() - (63 - i) * 60_000) },
      });
    await send(fx, 'a', comps(10));
    sendEmail.mockClear();
    await send(fx, 'a', comps(0));
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail.mock.calls[0]![0].text).toMatch(
      /2 more submissions .*[bc], [bc]/
    );
  });

  it('sends a bounded number of e-mails when 30 refs are dropped', async () => {
    const fx = await newProject();
    const refs = Array.from({ length: 30 }, (_, i) => `branch-${i}`);
    for (const ref of refs) await send(fx, ref, comps(10));
    sendEmail.mockClear();

    for (const ref of refs) await send(fx, ref, comps(0));

    expect(await audits(fx, 'components-dropped')).toHaveLength(30);
    expect(sendEmail.mock.calls.length).toBeLessThanOrEqual(2); // one notification, to the 2 verified OWNER / ADMIN
  });

  it('notifies once when two submissions arrive together', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(40));
    await send(fx, 'other', comps(40));
    sendEmail.mockClear();

    // Three at once is more than a team may run by default (half of CI_CHECK_MAX_CONCURRENCY = 4)
    process.env['CI_CHECK_MAX_CONCURRENCY'] = '6';
    let statuses: number[];
    try {
      statuses = await Promise.all([
        post(fx, 'main', comps(0)).then(r => r.status),
        post(fx, 'other', comps(0)).then(r => r.status),
        post(fx, 'main', comps(2)).then(r => r.status),
      ]);
    } finally {
      delete process.env['CI_CHECK_MAX_CONCURRENCY'];
    }
    await flush();

    expect(statuses).toEqual([200, 200, 200]);
    expect(await audits(fx, 'components-dropped')).toHaveLength(3);
    expect(sendEmail).toHaveBeenCalledTimes(2); // one notification
  });

  it('answers 200, counts the failure and marks the row when delivery fails, and notifies again on the next detection', async () => {
    sendEmail.mockRejectedValue(new Error('smtp down'));
    saveFails = true;
    const emailBefore = await failures('email');
    const appBefore = await failures('in_app');
    const fx = await newProject();
    await send(fx, 'main', comps(40));

    expect(await send(fx, 'main', comps(0))).toBe(200);

    const [row] = await audits(fx);
    expect(row!.details).toMatchObject({ notify: true, deliveryFailed: true });
    expect(await failures('email')).toBe(emailBefore + 2);
    expect(await failures('in_app')).toBe(appBefore + 3);

    // Not suppressed by a notification that was never delivered
    sendEmail.mockResolvedValue({ success: true });
    saveFails = false;
    await send(fx, 'main', comps(40));
    sendEmail.mockClear();
    await send(fx, 'main', comps(0));
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect((await audits(fx)).at(-1)!.details).toMatchObject({
      deliveryFailed: false,
    });

    // sendEmail answering "not sent" is a failure too
    sendEmail.mockResolvedValue({ success: false, error: 'x' });
    const other = await newProject();
    await send(other, 'main', comps(40));
    expect(await send(other, 'main', comps(0))).toBe(200);
    expect((await audits(other))[0]!.details).toMatchObject({
      deliveryFailed: true,
    });
  });

  it('answers before a delivery that never finishes', async () => {
    let release: (v: { success: boolean }) => void = () => undefined;
    const fx = await newProject();
    await send(fx, 'main', comps(40));
    sendEmail.mockImplementationOnce(
      () => new Promise(resolve => (release = resolve))
    );

    const status = await Promise.race([
      post(fx, 'main', comps(0)).then(r => r.status),
      new Promise<string>(resolve => setTimeout(() => resolve('late'), 5000)),
    ]);

    expect(status).toBe(200);
    expect(await audits(fx)).toHaveLength(1);
    // The worker side: the job is delivered after the response, and a slow SMTP only keeps the worker waiting
    const draining = flush();
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
    release({ success: true });
    await draining;
  });

  it('writes no audit row when the head cannot be stored', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(40));
    const failing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => unknown, options: unknown) =>
          target.$transaction(
            tx =>
              fn(
                new Proxy(tx, {
                  get(inner, name, r) {
                    if (name !== '$executeRaw')
                      return Reflect.get(inner, name, r);
                    return (
                      strings: TemplateStringsArray,
                      ...values: unknown[]
                    ) => {
                      if (
                        strings
                          .join('')
                          .includes('INSERT INTO project_ref_heads')
                      )
                        return Promise.reject(new Error('head upsert failed'));
                      return (inner as PrismaClient).$executeRaw(
                        strings,
                        ...values
                      );
                    };
                  },
                })
              ) as never,
            options as never
          );
      },
    });

    await expect(
      runCheck(
        failing,
        { projectId: fx.projectId, tokenId: fx.tokenId, now: new Date() },
        {
          ref: 'main',
          lockfileKind: 'pnpm-lock',
          components: comps(0),
        } as never
      )
    ).rejects.toThrow('head upsert failed');

    expect(await audits(fx)).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('detects a thief who replaces the real packages step by step, each submission staying under half of the previous set', async () => {
    const fx = await newProject();
    await send(fx, 'main', range('real', 0, 100)); // L
    // S1: 51 of L and 50 invented ones: 49% of L is missing, which is not a drop
    expect(
      await send(fx, 'main', [
        ...range('real', 0, 51),
        ...range('fake-a', 0, 50),
      ])
    ).toBe(200);
    expect(await audits(fx, 'components-dropped')).toHaveLength(0);
    // S2: 1 real, S1's invented ones, 51 new invented ones: 49.5% of S1 is missing, but 99% of L is
    expect(
      await send(fx, 'main', [
        ...range('real', 51, 52),
        ...range('fake-a', 0, 50),
        ...range('fake-b', 0, 51),
      ])
    ).toBe(200);
    expect(await audits(fx, 'components-dropped')).toHaveLength(1);
    expect(sendEmail.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect((await audits(fx, 'components-dropped'))[0]!.details).toMatchObject({
      previousCount: 100,
      missingCount: 99,
    });
    // S3: nothing real is left; still compared with L
    await send(fx, 'main', range('fake-c', 0, 103));
    expect(await realLeft(fx, 'main')).toBe(0);
    expect(
      (await audits(fx, 'components-dropped')).length
    ).toBeGreaterThanOrEqual(2);
  });

  it('detects the same replacement while the count grows', async () => {
    const fx = await newProject();
    await send(fx, 'main', range('real', 0, 100));
    await send(fx, 'main', [
      ...range('real', 0, 51),
      ...range('fake-a', 0, 60),
    ]);
    await send(fx, 'main', [
      ...range('real', 51, 52),
      ...range('fake-a', 0, 60),
      ...range('fake-b', 0, 60),
    ]);
    await send(fx, 'main', [
      ...range('fake-a', 0, 60),
      ...range('fake-b', 0, 60),
      ...range('fake-c', 0, 20),
    ]);

    expect(await audits(fx, 'components-dropped')).not.toHaveLength(0);
    expect(sendEmail).toHaveBeenCalled();
  });

  it('does not flag an update that bumps three tenths of the versions', async () => {
    const fx = await newProject();
    await send(fx, 'main', range('real', 0, 100));
    await send(fx, 'main', [
      ...range('real', 0, 70),
      ...range('real', 70, 100, '2.0.0'),
    ]);

    expect(await audits(fx, 'components-dropped')).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('compares with the head from before the window too', async () => {
    const fx = await newProject();
    await send(fx, 'main', range('real', 0, 100));
    await db.dependencySnapshot.updateMany({
      where: { projectId: fx.projectId },
      data: { createdAt: new Date(Date.now() - 10 * 86_400_000) },
    });

    await send(fx, 'main', range('fake-a', 0, 100));

    expect((await audits(fx, 'components-dropped'))[0]!.details).toMatchObject({
      previousCount: 100,
      missingCount: 100,
    });
  });

  it('keeps a decoy on a pull-request ref from using up the notification of a real branch', async () => {
    const fx = await newProject();
    await send(fx, 'main', comps(10));
    await send(fx, '5/merge', comps(10));
    await send(fx, '5/merge', comps(0)); // the decoy: a drop, in its own scope
    expect(sendEmail).not.toHaveBeenCalled();
    sendEmail.mockClear();

    await send(fx, 'main', comps(0));

    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('retries only the target that failed, at most 3 notifications per hour, and not the others again', async () => {
    sendEmail.mockImplementation(async ({ to }: { to: string }) =>
      to === owner.email
        ? { success: false, error: 'mailbox full' }
        : { success: true }
    );
    const fx = await newProject();
    const refs = Array.from({ length: 10 }, (_, i) => `branch-${i}`);
    for (const ref of refs) await send(fx, ref, comps(10));
    sendEmail.mockClear();

    for (const ref of refs) await send(fx, ref, comps(0));

    const to = sendEmail.mock.calls.map(c => c[0].to);
    expect(to.filter(a => a === admin.email)).toHaveLength(1);
    expect(to.filter(a => a === owner.email)).toHaveLength(3);
    expect(await audits(fx, 'components-dropped')).toHaveLength(10);
  });

  it('does not tell anyone when nobody is left to tell (no OWNER / ADMIN)', async () => {
    const lonely = await db.team.create({
      data: { name: `lonely-${stamp}`, slug: `lonely-${stamp}` },
    });
    const fx = await newProject(lonely.id);
    await send(fx, 'main', comps(30));

    expect(await send(fx, 'main', comps(0))).toBe(200);
    expect(await audits(fx)).toHaveLength(1);
    expect(sendEmail).not.toHaveBeenCalled();
    await db.team.delete({ where: { id: lonely.id } });
  });
});

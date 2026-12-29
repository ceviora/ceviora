// @vitest-environment node
/**
 * PTL-8' stage 2: persisted in-app notifications against a real PostgreSQL. The worker's delivery
 * (`deliverSuspicious`), the helper that writes the table, the four API routes and the retention are the real code; the
 * only things replaced are SMTP (a spy) and the Socket.IO server (`globalThis.io`, a recorder).
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/un_s2 DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/user-notifications.db.test.ts
 */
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
import { signAccessToken } from '@/app/api/_lib/auth';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { EmailService } from '@/app/lib/services/email';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
const ACTION = 'supply_chain.submission.suspicious';
const TYPE = ACTION;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)('persisted in-app notifications (PTL-8 stage 2)', () => {
  let db: PrismaClient;
  let delivery: typeof import('@/app/lib/supply-chain/suspicious-delivery');
  let helper: typeof import('@/app/lib/notifications/user-notifications');
  let retention: typeof import('@/app/lib/notifications/retention');
  let list: { GET: Handler };
  let count: { GET: Handler };
  let readOne: { PATCH: Handler };
  let readAll: { POST: Handler };
  let queries: typeof import('@/app/lib/notifications/user-notification-queries');
  let retentionWorker: typeof import('@/app/workers/user-notification-retention-worker');

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamA: string;
  let teamB: string;
  let projectA: string;
  let projectB: string;
  let emitted: Array<{ room: string; payload: any }>;
  let ioFails: boolean;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  const savedEnv = process.env['NEXT_PUBLIC_APP_URL'];

  const call = callerFor(users, { clientIp: '198.51.100.30' });
  const getList = (as: string, query = '') =>
    call(list.GET, 'GET', `/api/notifications${query}`, { as });
  const unreadCount = async (as: string) =>
    (await call(count.GET, 'GET', '/api/notifications/unread-count', { as }))
      .body.count;

  /** The audit row `recordSuspiciousSubmission` writes, as the worker finds it. */
  const auditRow = async (
    projectId: string,
    over: Record<string, unknown> = {}
  ) =>
    (
      await db.auditLog.create({
        data: {
          userId: null,
          action: ACTION,
          resource: 'supply_chain_project',
          resourceId: projectId,
          details: {
            projectId,
            ref: 'main',
            kind: 'components-dropped',
            scope: 'default',
            previousCount: 40,
            currentCount: 0,
            notify: true,
            retry: false,
            delivered: false,
            deliveredTargets: [],
            deliveryFailed: false,
            suppressedCount: 0,
            suppressedRefs: [],
            retryTargets: null,
            ...over,
          },
        },
      })
    ).id;
  const deliver = (auditId: string, database: PrismaClient = db) =>
    delivery.deliverSuspicious(database, auditId, { finalAttempt: false });
  const rowsOf = (userId: string) =>
    db.userNotification.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  const sample = (
    over: Partial<Parameters<typeof helper.saveUserNotification>[2]> = {}
  ) => ({
    type: helper.SUSPICIOUS_NOTIFICATION_TYPE,
    severity: 'HIGH' as const,
    title: 'title',
    body: 'body',
    link: '/dashboard/projects/p',
    metadata: { projectId: projectA, auditId: 'a1' },
    dedupeKey: `k-${Math.random()}`,
    ...over,
  });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    delivery = await import('@/app/lib/supply-chain/suspicious-delivery');
    helper = await import('@/app/lib/notifications/user-notifications');
    retention = await import('@/app/lib/notifications/retention');
    list = await import('@/app/api/notifications/route');
    count = await import('@/app/api/notifications/unread-count/route');
    readOne = await import('@/app/api/notifications/[id]/read/route');
    readAll = await import('@/app/api/notifications/read-all/route');
    queries = await import('@/app/lib/notifications/user-notification-queries');
    retentionWorker =
      await import('@/app/workers/user-notification-retention-worker');

    teamA = (
      await db.team.create({
        data: { name: `un-a-${stamp}`, slug: `un-a-${stamp}` },
      })
    ).id;
    teamB = (
      await db.team.create({
        data: { name: `un-b-${stamp}`, slug: `un-b-${stamp}` },
      })
    ).id;
    const member = async (
      name: string,
      team: string | null,
      role: 'OWNER' | 'ADMIN' | 'MEMBER',
      leftAt: Date | null = null
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
          emailVerified: true,
        },
      });
      if (team)
        await db.teamMember.create({
          data: { userId: user.id, teamId: team, role, leftAt },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await member('owner', teamA, 'OWNER');
    await member('admin', teamA, 'ADMIN');
    await member('member', teamA, 'MEMBER');
    await member('left', teamA, 'ADMIN', new Date(Date.now() - 1000));
    await member('outsider', teamB, 'OWNER');
    projectA = (
      await db.supplyChainProject.create({
        data: { teamId: teamA, name: 'web', slug: 'web' },
      })
    ).id;
    projectB = (
      await db.supplyChainProject.create({
        data: { teamId: teamB, name: 'other', slug: 'other' },
      })
    ).id;
  });

  beforeEach(async () => {
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
    emitted = [];
    ioFails = false;
    (globalThis as { io?: unknown }).io = {
      to: (room: string) => {
        if (ioFails) throw new Error('socket down');
        return {
          emit: (_e: string, payload: unknown) =>
            emitted.push({ room, payload }),
        };
      },
    };
    await db.userNotification.deleteMany({
      where: { userId: { in: Object.values(users).map(u => u.id) } },
    });
  });

  afterEach(() => {
    sendEmail.mockRestore();
    delete (globalThis as { io?: unknown }).io;
    if (savedEnv === undefined) delete process.env['NEXT_PUBLIC_APP_URL'];
    else process.env['NEXT_PUBLIC_APP_URL'] = savedEnv;
  });

  afterAll(async () => {
    if (db) {
      await db.auditLog.deleteMany({
        where: { action: ACTION, resourceId: { in: [projectA, projectB] } },
      });
      await db.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    }
  });

  describe('worker: save', () => {
    it('stores a row for every recipient even when nobody is online (the socket is down), and records the targets', async () => {
      ioFails = true; // an emit that fails must not undo or fail the save
      const id = await auditRow(projectA);
      expect(await deliver(id)).toBe('delivered');

      for (const name of ['owner', 'admin']) {
        const rows = await rowsOf(users[name]!.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          type: TYPE,
          severity: 'HIGH',
          dedupeKey: id,
          link: `/dashboard/projects/${projectA}`,
          readAt: null,
        });
        expect(rows[0]!.metadata).toEqual({ projectId: projectA, auditId: id });
        expect(rows[0]!.body).not.toContain('DELETE '); // the revocation steps with absolute URLs are e-mail only
      }
      const details = (await db.auditLog.findUniqueOrThrow({ where: { id } }))
        .details as any;
      expect(details.delivered).toBe(true);
      expect(details.deliveredTargets).toEqual(
        expect.arrayContaining([
          `${users['owner']!.id}:in_app`,
          `${users['admin']!.id}:in_app`,
        ])
      );
    });

    it('the socket event carries the stored row id and no text', async () => {
      const id = await auditRow(projectA);
      await deliver(id);
      const ownerRow = (await rowsOf(users['owner']!.id))[0]!;
      const toOwner = emitted.filter(
        e => e.room === `user:${users['owner']!.id}`
      );
      expect(toOwner).toHaveLength(1);
      expect(toOwner[0]!.payload).toEqual({
        kind: 'user-notification',
        id: ownerRow.id,
      });
    });

    it('a retry of the same job stores no second copy', async () => {
      const id = await auditRow(projectA);
      await deliver(id);
      // as if the process died before the success was recorded: the row says nothing was reached
      await db.auditLog.update({
        where: { id },
        data: {
          details: {
            ...((await db.auditLog.findUniqueOrThrow({ where: { id } }))
              .details as object),
            delivered: false,
            deliveredTargets: [],
          },
        },
      });
      await deliver(id);
      await deliver(id);
      expect(await rowsOf(users['owner']!.id)).toHaveLength(1);
      expect(await rowsOf(users['admin']!.id)).toHaveLength(1);
    });

    it('does not store for another team, a plain member, someone who left, or a second notification of another audit row', async () => {
      await deliver(await auditRow(projectA));
      for (const name of ['member', 'left', 'outsider'])
        expect(await rowsOf(users[name]!.id)).toHaveLength(0);
      // a project of team B reaches team B only
      await deliver(await auditRow(projectB));
      expect(await rowsOf(users['outsider']!.id)).toHaveLength(1);
      expect(await rowsOf(users['owner']!.id)).toHaveLength(1);
    });

    it('a failed save is not recorded as reached and is retried by the next attempt', async () => {
      const id = await auditRow(projectA);
      let fail = true;
      const flaky = new Proxy(db, {
        get(target, prop) {
          if (prop === 'userNotification') {
            return new Proxy(target.userNotification, {
              get(delegate, method) {
                if (method === 'createMany' && fail)
                  return async () => {
                    throw new Error('db blip');
                  };
                return (delegate as any)[method].bind(delegate);
              },
            });
          }
          const value = (target as any)[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(deliver(id, flaky)).rejects.toThrow(/not delivered/);
      expect(await rowsOf(users['owner']!.id)).toHaveLength(0);
      let details = (await db.auditLog.findUniqueOrThrow({ where: { id } }))
        .details as any;
      expect(details.delivered).toBe(false);
      expect(details.deliveredTargets).not.toContain(
        `${users['owner']!.id}:in_app`
      );
      expect(emitted).toHaveLength(0); // nothing is signalled for a row that does not exist

      fail = false;
      expect(await deliver(id, flaky)).toBe('delivered');
      expect(await rowsOf(users['owner']!.id)).toHaveLength(1);
      details = (await db.auditLog.findUniqueOrThrow({ where: { id } }))
        .details as any;
      expect(details.delivered).toBe(true);
    });

    it('a long project name (255), five 100-character refs and a long APP_URL still save, within the columns', async () => {
      process.env['NEXT_PUBLIC_APP_URL'] =
        `https://${'a'.repeat(1500)}.example.test`;
      const project = await db.supplyChainProject.create({
        data: { teamId: teamA, name: '名'.repeat(255), slug: `long-${stamp}` },
      });
      const refs = Array.from({ length: 5 }, (_, i) => `${i}`.repeat(100));
      const id = await auditRow(project.id, {
        ref: 'r'.repeat(300),
        suppressedCount: 9,
        suppressedRefs: refs,
      });
      expect(await deliver(id)).toBe('delivered');
      const [row] = await rowsOf(users['owner']!.id);
      expect(Array.from(row!.title).length).toBeLessThanOrEqual(300);
      expect(Array.from(row!.body).length).toBeLessThanOrEqual(2000);
      expect(row!.title).toContain('名'.repeat(200));
      await db.supplyChainProject.delete({ where: { id: project.id } });
    });
  });

  describe('helper: columns, link, metadata', () => {
    it('cuts by code points with an ellipsis and never splits a surrogate pair; drops NUL', async () => {
      const text = '😀'.repeat(400);
      const cut = helper.truncateToColumn(text, 300);
      expect(Array.from(cut)).toHaveLength(300);
      expect(cut.endsWith('…')).toBe(true);
      expect(cut.slice(0, -1)).toBe('😀'.repeat(299));
      expect(helper.truncateToColumn('abc', 300)).toBe('abc');
      expect(helper.truncateToColumn('a'.repeat(300), 300)).toBe(
        'a'.repeat(300)
      );
      expect(helper.truncateToColumn('a\u0000b', 10)).toBe('ab');

      const saved = await helper.saveUserNotification(
        db,
        users['owner']!.id,
        sample({ title: '😀'.repeat(400), body: 'x\u0000'.repeat(3000) })
      );
      const row = await db.userNotification.findUniqueOrThrow({
        where: { id: saved.id },
      });
      expect(Array.from(row.title)).toHaveLength(300);
      expect(Array.from(row.body)).toHaveLength(2000);
      expect(row.body).not.toContain('\u0000');
    });

    it.each([
      ['javascript:', 'javascript:alert(1)'],
      ['protocol-relative', '//evil.example'],
      ['backslash', '/\\evil.example'],
      ['absolute https', 'https://evil.example/x'],
      ['control character', '/ok\u0001//evil'],
      ['newline', '/ok\n//evil'],
      ['dot-dot segment', '/dashboard/../admin'],
      ['dot segment', '/dashboard/./x'],
      ['encoded dot-dot segment', '/dashboard/%2e%2e/admin'],
      ['encoded slash', '/dashboard%2F..%2Fadmin'],
      ['encoded backslash', '/dashboard%5cadmin'],
    ])(
      'a %s link is stored as null and never returned as an href',
      async (_name, link) => {
        const saved = await helper.saveUserNotification(
          db,
          users['owner']!.id,
          sample({ link })
        );
        const row = await db.userNotification.findUniqueOrThrow({
          where: { id: saved.id },
        });
        expect(row.link).toBeNull();
        const body = (await getList('owner')).body;
        expect(body.items.find((i: any) => i.id === saved.id).link).toBeNull();
      }
    );

    it('keeps a safe link, and the API checks again a row that was written some other way', async () => {
      const ok = await helper.saveUserNotification(
        db,
        users['owner']!.id,
        sample({ link: '/dashboard/projects/a.b/c...d?tab=tokens#x' })
      );
      expect(
        (await db.userNotification.findUniqueOrThrow({ where: { id: ok.id } }))
          .link
      ).toBe('/dashboard/projects/a.b/c...d?tab=tokens#x');
      const raw = await db.userNotification.create({
        data: {
          userId: users['owner']!.id,
          type: TYPE,
          title: 't',
          body: 'b',
          link: '//evil',
          dedupeKey: `raw-${stamp}`,
          metadata: { projectId: projectA, auditId: 'x' },
        },
      });
      const items = (await getList('owner')).body.items;
      expect(items.find((i: any) => i.id === raw.id).link).toBeNull();
      expect(items.find((i: any) => i.id === ok.id).link).toBe(
        '/dashboard/projects/a.b/c...d?tab=tokens#x'
      );
    });

    it('rejects metadata that does not fit the schema of its type, and a type without one', async () => {
      const owner = users['owner']!.id;
      await expect(
        helper.saveUserNotification(
          db,
          owner,
          sample({
            metadata: { projectId: projectA, auditId: 'a', secret: 'x' },
          })
        )
      ).rejects.toThrow();
      await expect(
        helper.saveUserNotification(
          db,
          owner,
          sample({ metadata: { projectId: projectA } })
        )
      ).rejects.toThrow();
      await expect(
        helper.saveUserNotification(
          db,
          owner,
          sample({ type: 'other.type' as never })
        )
      ).rejects.toThrow();
      await expect(
        helper.saveUserNotification(db, owner, sample({ dedupeKey: '' }))
      ).rejects.toThrow();
      expect(await rowsOf(owner)).toHaveLength(0);
    });
  });

  describe('API', () => {
    const seed = async (
      as: string,
      n: number,
      over: Record<string, unknown> = {}
    ) => {
      const created = [];
      for (let i = 0; i < n; i++)
        created.push(
          await db.userNotification.create({
            data: {
              userId: users[as]!.id,
              type: TYPE,
              severity: 'HIGH',
              title: `t${i}`,
              body: `b${i}`,
              link: '/dashboard',
              dedupeKey: `seed-${as}-${Math.random()}`,
              metadata: { projectId: projectA, auditId: 'x' },
              ...over,
            },
          })
        );
      return created;
    };

    it('401 without a session, and for a project token', async () => {
      const projectToken = generateProjectToken().token;
      for (const [handler, method, path] of [
        [list.GET, 'GET', '/api/notifications'],
        [count.GET, 'GET', '/api/notifications/unread-count'],
        [readOne.PATCH, 'PATCH', '/api/notifications/x/read'],
        [readAll.POST, 'POST', '/api/notifications/read-all'],
      ] as const) {
        expect(
          (await call(handler, method, path, { params: { id: 'x' } })).status
        ).toBe(401);
        expect(
          (
            await call(handler, method, path, {
              bearer: projectToken,
              params: { id: 'x' },
            })
          ).status
        ).toBe(401);
        expect(
          (
            await call(handler, method, path, {
              bearer: 'garbage',
              params: { id: 'x' },
            })
          ).status
        ).toBe(401);
      }
    });

    it('lists only the caller own notifications, with exactly the allowed keys (no metadata)', async () => {
      await seed('owner', 2);
      await seed('admin', 3);
      const { status, body } = await getList('owner');
      expect(status).toBe(200);
      expect(body.items).toHaveLength(2);
      expect(Object.keys(body).sort()).toEqual(['items', 'nextCursor']);
      for (const item of body.items)
        expect(Object.keys(item).sort()).toEqual(
          [
            ...[
              'id',
              'type',
              'severity',
              'title',
              'body',
              'link',
              'createdAt',
              'readAt',
            ],
          ].sort()
        );
      expect(JSON.stringify(body)).not.toContain('metadata');
      expect(JSON.stringify(body)).not.toContain(users['admin']!.id);
    });

    it('unreadOnly, the unread count, and the limit and cursor validation', async () => {
      const rows = await seed('owner', 3);
      await db.userNotification.update({
        where: { id: rows[0]!.id },
        data: { readAt: new Date() },
      });
      expect(
        (await getList('owner', '?unreadOnly=true')).body.items
      ).toHaveLength(2);
      expect(
        (await getList('owner', '?unreadOnly=false')).body.items
      ).toHaveLength(3);
      expect(await unreadCount('owner')).toBe(2);
      expect(await unreadCount('admin')).toBe(0);
      for (const query of [
        '?limit=0',
        '?limit=51',
        '?limit=abc',
        '?unreadOnly=yes',
        '?cursor=not-a-cursor',
        `?cursor=${Buffer.from('["x","y"]').toString('base64url')}`,
      ])
        expect((await getList('owner', query)).status).toBe(400);
      expect((await getList('owner', '?limit=50')).status).toBe(200);
    });

    it('pages by (createdAt, id): rows with the same createdAt are neither repeated nor skipped', async () => {
      const same = new Date(Date.now() - 5 * DAY);
      const before = new Date(Date.now() - 6 * DAY);
      const after = new Date(Date.now() - 4 * DAY);
      await seed('owner', 7, { createdAt: same });
      await seed('owner', 2, { createdAt: before });
      await seed('owner', 1, { createdAt: after });
      const expected = (
        await db.userNotification.findMany({
          where: { userId: users['owner']!.id },
        })
      )
        .sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            (a.id < b.id ? 1 : -1)
        )
        .map(r => r.id);

      for (const limit of [1, 2, 3, 4, 10]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        for (let guard = 0; guard < 20; guard++) {
          const page: any = (
            await getList(
              'owner',
              `?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`
            )
          ).body;
          seen.push(...page.items.map((i: any) => i.id));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        expect(seen).toEqual(expected);
      }
    });

    it('PATCH read: own row 200 and readAt set once; another user id 404 and their readAt untouched; unknown id 404', async () => {
      const [mine] = await seed('owner', 1);
      const [theirs] = await seed('admin', 1);
      const patch = (as: string, id: string) =>
        call(readOne.PATCH, 'PATCH', `/api/notifications/${id}/read`, {
          as,
          params: { id },
        });

      expect((await patch('owner', theirs!.id)).status).toBe(404);
      expect((await patch('owner', 'no-such-id')).status).toBe(404);
      expect(
        (
          await db.userNotification.findUniqueOrThrow({
            where: { id: theirs!.id },
          })
        ).readAt
      ).toBeNull();

      expect((await patch('owner', mine!.id)).status).toBe(200);
      const first = (
        await db.userNotification.findUniqueOrThrow({ where: { id: mine!.id } })
      ).readAt;
      expect(first).not.toBeNull();
      expect((await patch('owner', mine!.id)).status).toBe(200); // reading again is fine and keeps the first time
      expect(
        (
          await db.userNotification.findUniqueOrThrow({
            where: { id: mine!.id },
          })
        ).readAt
      ).toEqual(first);
      expect(await unreadCount('owner')).toBe(0);
      expect(await unreadCount('admin')).toBe(1);
    });

    it('read-all marks the caller own notifications up to `before`; one that arrived after stays unread', async () => {
      const t = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY);
      await seed('owner', 1, { createdAt: t(3) });
      await seed('owner', 1, { createdAt: t(2) });
      const [shown] = await seed('owner', 1, { createdAt: t(1) });
      const [arrived] = await seed('owner', 1, { createdAt: new Date() }); // not on the screen that was drawn
      await seed('admin', 2);
      const readAllAs = (body: unknown) =>
        call(readAll.POST, 'POST', '/api/notifications/read-all', {
          as: 'owner',
          body,
        });

      const result = await readAllAs({
        before: shown!.createdAt.toISOString(),
      });
      expect(result).toMatchObject({ status: 200, body: { updated: 3 } });
      expect(await unreadCount('owner')).toBe(1);
      expect(
        (
          await db.userNotification.findUniqueOrThrow({
            where: { id: arrived!.id },
          })
        ).readAt
      ).toBeNull();
      expect(await unreadCount('admin')).toBe(2);
    });

    it('read-all needs a valid `before` and nothing else', async () => {
      await seed('owner', 1);
      for (const body of [
        undefined,
        {},
        { before: 'yesterday' },
        { before: 5 },
        { before: new Date().toISOString(), userId: users['admin']!.id },
      ])
        expect(
          (
            await call(readAll.POST, 'POST', '/api/notifications/read-all', {
              as: 'owner',
              body,
            })
          ).status
        ).toBe(400);
      expect(await unreadCount('owner')).toBe(1);
    });

    it('a type that is not registered is neither listed nor counted nor marked, even if its row is inserted directly', async () => {
      await db.userNotification.create({
        data: {
          userId: users['owner']!.id,
          type: 'unregistered.type',
          title: 'x',
          body: 'y',
          dedupeKey: `unreg-${stamp}`,
          metadata: { projectId: projectA },
        },
      });
      const raw = await db.userNotification.findFirstOrThrow({
        where: { dedupeKey: `unreg-${stamp}` },
      });
      expect((await getList('owner')).body.items).toHaveLength(0);
      expect(
        (await getList('owner', '?unreadOnly=true')).body.items
      ).toHaveLength(0);
      expect(await unreadCount('owner')).toBe(0);
      expect(
        (
          await call(
            readOne.PATCH,
            'PATCH',
            `/api/notifications/${raw.id}/read`,
            { as: 'owner', params: { id: raw.id } }
          )
        ).status
      ).toBe(404);
      await call(readAll.POST, 'POST', '/api/notifications/read-all', {
        as: 'owner',
        body: { before: new Date(Date.now() + DAY).toISOString() },
      });
      expect(
        (await db.userNotification.findUniqueOrThrow({ where: { id: raw.id } }))
          .readAt
      ).toBeNull();
    });

    it('every registered type declares who may read it; with no registered type nothing is visible', () => {
      const entries = Object.entries(helper.notificationTypes);
      expect(entries.length).toBeGreaterThan(0);
      for (const [type, definition] of entries) {
        expect(['self', 'project-manager', 'team-member'], type).toContain(
          definition.access
        );
        expect(definition.schema, type).toBeDefined();
      }
      expect(JSON.stringify(queries.buildVisibleRule({}).strings)).toContain(
        'FALSE'
      );
    });

    it('a notification that is hidden from the caller answers PATCH 404 and keeps readAt', async () => {
      await deliver(await auditRow(projectA));
      const mine = (await rowsOf(users['admin']!.id))[0]!;
      const membership = {
        where: { userId_teamId: { userId: users['admin']!.id, teamId: teamA } },
      };
      await db.teamMember.update({
        ...membership,
        data: { leftAt: new Date() },
      });
      const result = await call(
        readOne.PATCH,
        'PATCH',
        `/api/notifications/${mine.id}/read`,
        { as: 'admin', params: { id: mine.id } }
      );
      expect(result.status).toBe(404);
      expect(
        (
          await db.userNotification.findUniqueOrThrow({
            where: { id: mine.id },
          })
        ).readAt
      ).toBeNull();
      await db.teamMember.update({ ...membership, data: { leftAt: null } });
    });

    it('a cookie session cannot change anything from another origin (403), and still can from this one', async () => {
      const [mine] = await seed('owner', 1);
      const cross = {
        'x-ceviora-client-ip': '198.51.100.31',
        origin: 'http://evil.example',
        host: 'localhost:33000',
      };
      const patch = (headers: Record<string, string>) =>
        call(readOne.PATCH, 'PATCH', `/api/notifications/${mine!.id}/read`, {
          as: 'owner',
          cookie: true,
          params: { id: mine!.id },
          headers,
        });
      const post = (headers: Record<string, string>) =>
        call(readAll.POST, 'POST', '/api/notifications/read-all', {
          as: 'owner',
          cookie: true,
          headers,
          body: { before: new Date().toISOString() },
        });
      expect((await patch(cross)).status).toBe(403);
      expect((await post(cross)).status).toBe(403);
      expect(await unreadCount('owner')).toBe(1);
      const same = {
        'x-ceviora-client-ip': '198.51.100.32',
        origin: 'http://localhost:33000',
        host: 'localhost:33000',
      };
      expect((await patch(same)).status).toBe(200);
    });

    it("another user's (createdAt, id) used as a cursor returns none of their rows", async () => {
      await seed('owner', 3);
      const [theirs] = await seed('admin', 3);
      const cursor = queries.encodeCursor(theirs!.createdAt, theirs!.id);
      const page = (await getList('owner', `?cursor=${cursor}`)).body;
      const adminIds = new Set(
        (await rowsOf(users['admin']!.id)).map(r => r.id)
      );
      for (const item of page.items) expect(adminIds.has(item.id)).toBe(false);
      expect(page.items.every((i: any) => i.title.startsWith('t'))).toBe(true);
    });
  });

  describe('SEC-6: someone who leaves the team stops seeing its notifications', () => {
    it('hidden while not an active OWNER / ADMIN of the project team, visible again when back', async () => {
      await deliver(await auditRow(projectA));
      expect((await getList('admin')).body.items).toHaveLength(1);
      expect(await unreadCount('admin')).toBe(1);

      const membership = {
        where: { userId_teamId: { userId: users['admin']!.id, teamId: teamA } },
      };
      await db.teamMember.update({
        ...membership,
        data: { leftAt: new Date() },
      });
      expect((await getList('admin')).body.items).toHaveLength(0);
      expect(await unreadCount('admin')).toBe(0);

      await db.teamMember.update({
        ...membership,
        data: { leftAt: null, role: 'MEMBER' },
      });
      expect((await getList('admin')).body.items).toHaveLength(0); // demoted: no longer a manager

      await db.teamMember.update({ ...membership, data: { role: 'ADMIN' } });
      expect((await getList('admin')).body.items).toHaveLength(1);

      await db.team.update({
        where: { id: teamA },
        data: { deletedAt: new Date() },
      });
      expect(await unreadCount('admin')).toBe(0);
      await db.team.update({ where: { id: teamA }, data: { deletedAt: null } });
      expect(await unreadCount('admin')).toBe(1);
      // the owner of the same team was never affected
      expect(await unreadCount('owner')).toBe(1);
    });
  });

  describe('SEC-6: the project, the team and the role', () => {
    it('hidden when the project is soft-deleted, the team is inactive, or the role is VIEWER; visible again when restored', async () => {
      await deliver(await auditRow(projectA));
      const membership = {
        where: { userId_teamId: { userId: users['admin']!.id, teamId: teamA } },
      };
      const visible = async () => (await getList('admin')).body.items.length;
      expect(await visible()).toBe(1);

      await db.supplyChainProject.update({
        where: { id: projectA },
        data: { deletedAt: new Date() },
      });
      expect(await visible()).toBe(0);
      expect(await unreadCount('admin')).toBe(0);
      await db.supplyChainProject.update({
        where: { id: projectA },
        data: { deletedAt: null },
      });
      expect(await visible()).toBe(1);

      await db.team.update({ where: { id: teamA }, data: { isActive: false } });
      expect(await visible()).toBe(0);
      expect(await unreadCount('admin')).toBe(0);
      await db.team.update({ where: { id: teamA }, data: { isActive: true } });
      expect(await visible()).toBe(1);

      await db.teamMember.update({ ...membership, data: { role: 'VIEWER' } });
      expect(await visible()).toBe(0);
      expect(await unreadCount('admin')).toBe(0);
      await db.teamMember.update({ ...membership, data: { role: 'ADMIN' } });
      expect(await visible()).toBe(1);
    });
  });

  describe('retention', () => {
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY);
    const make = (
      key: string,
      createdDaysAgo: number,
      readDaysAgo: number | null
    ) =>
      db.userNotification.create({
        data: {
          userId: users['owner']!.id,
          type: TYPE,
          title: key,
          body: key,
          dedupeKey: key,
          metadata: { projectId: projectA, auditId: key },
          createdAt: at(createdDaysAgo),
          readAt: readDaysAgo === null ? null : at(readDaysAgo),
        },
      });

    it('deletes read for more than 90 days and anything created more than 180 days ago, and keeps the rest', async () => {
      await make('read-91', 100, 91);
      await make('read-89', 100, 89);
      await make('read-10-created-100', 100, 10);
      await make('unread-181', 181, null);
      await make('unread-179', 179, null);
      await make('read-recent-but-old', 200, 1); // created more than 180 days ago: goes even though it was read yesterday
      await make('fresh-unread', 1, null);

      const result = await retention.pruneUserNotifications(db);
      expect(result).toEqual({ deleted: 3, truncated: false });
      const left = (await rowsOf(users['owner']!.id))
        .map(r => r.dedupeKey)
        .sort();
      expect(left).toEqual([
        'fresh-unread',
        'read-10-created-100',
        'read-89',
        'unread-179',
      ]);
    });

    it('deletes in batches, stops at the batch limit and continues next time', async () => {
      for (let i = 0; i < 7; i++) await make(`old-${i}`, 200, null);
      await make('keep', 1, null);
      const first = await retention.pruneUserNotifications(db, {
        batchSize: 2,
        maxBatches: 2,
      });
      expect(first).toEqual({ deleted: 4, truncated: true });
      const second = await retention.pruneUserNotifications(db, {
        batchSize: 2,
        maxBatches: 10,
      });
      expect(second).toEqual({ deleted: 3, truncated: false });
      expect((await rowsOf(users['owner']!.id)).map(r => r.dedupeKey)).toEqual([
        'keep',
      ]);
    });

    it('the job does nothing and keeps every row while the switch is off', async () => {
      await make('old-unread', 200, null);
      delete process.env['USER_NOTIFICATION_RETENTION_ENABLED'];
      expect(
        await retentionWorker.processUserNotificationRetentionJob()
      ).toBeNull();
      process.env['USER_NOTIFICATION_RETENTION_ENABLED'] = 'false';
      try {
        expect(
          await retentionWorker.processUserNotificationRetentionJob()
        ).toBeNull();
      } finally {
        delete process.env['USER_NOTIFICATION_RETENTION_ENABLED'];
      }
      expect((await rowsOf(users['owner']!.id)).map(r => r.dedupeKey)).toEqual([
        'old-unread',
      ]);
    });

    it('is opt-in', () => {
      expect(retention.userNotificationRetentionEnabled({})).toBe(false);
      expect(
        retention.userNotificationRetentionEnabled({
          USER_NOTIFICATION_RETENTION_ENABLED: '1',
        })
      ).toBe(false);
      expect(
        retention.userNotificationRetentionEnabled({
          USER_NOTIFICATION_RETENTION_ENABLED: 'true',
        })
      ).toBe(true);
    });
  });
});

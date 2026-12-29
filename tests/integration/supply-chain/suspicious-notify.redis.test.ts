// @vitest-environment node
/**
 * PTL-2' (ADR-0023) with a real Redis: the `supply-chain-notify` queue and worker of BullMQ (retry, backoff, the job
 * kept as failed), and the in-app event from the worker process to a browser connected to ANOTHER Socket.IO server
 * through the Redis adapter (the path server.ts uses), without `global.io` on the worker side.
 *
 *   U=postgresql://postgres:pw@127.0.0.1:39778/t; R=redis://127.0.0.1:39790
 *   SUPPLY_CHAIN_IT_DATABASE_URL=$U SUPPLY_CHAIN_IT_REDIS_URL=$R DATABASE_URL=$U REDIS_URL=$R pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/suspicious-notify.redis.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { io as connect, type Socket } from 'socket.io-client';
import { Redis } from 'ioredis';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { EmailService } from '@/app/lib/services/email';

const dbUrl = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const redisUrl = process.env['SUPPLY_CHAIN_IT_REDIS_URL'];
const ACTION = 'supply_chain.submission.suspicious';

describe.skipIf(!dbUrl || !redisUrl)(
  'suspicious notification queue with Redis',
  () => {
    let db: PrismaClient;
    let teamId: string;
    let userId: string;
    let stamp: number;
    let web: SocketIOServer;
    let http: HttpServer;
    let browser: Socket;
    let pub: Redis;
    let sub: Redis;
    let sendEmail: ReturnType<typeof vi.spyOn>;
    const received: any[] = [];

    beforeAll(async () => {
      process.env['DATABASE_URL'] = dbUrl;
      process.env['REDIS_URL'] = redisUrl;
      process.env['SUPPLY_CHAIN_NOTIFY_BACKOFF_MS'] = '20';
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: dbUrl, max: 5 });
      stamp = Date.now();
      const team = await db.team.create({
        data: { name: `rds-${stamp}`, slug: `rds-${stamp}` },
      });
      teamId = team.id;
      const user = await db.user.create({
        data: {
          email: `rds-${stamp}@example.test`,
          passwordHash: 'x',
          name: 'rds',
          emailVerified: true,
        },
      });
      userId = user.id;
      await db.teamMember.create({ data: { teamId, userId, role: 'OWNER' } });

      // The "web process": its own Socket.IO server with the Redis adapter, and a browser in the user's room
      pub = new Redis(redisUrl!);
      sub = pub.duplicate();
      http = createServer();
      web = new SocketIOServer(http);
      web.adapter(createAdapter(pub, sub));
      web.on('connection', socket => void socket.join(`user:${userId}`));
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
      browser = connect(
        `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
        {
          transports: ['websocket'],
        }
      );
      browser.on('notification', payload => received.push(payload));
      await new Promise<void>(resolve => browser.on('connect', resolve));
      await new Promise(resolve => setTimeout(resolve, 200)); // the room join
    });

    afterAll(async () => {
      const worker = await import('@/app/workers/supply-chain-notify-worker');
      await worker.stopSupplyChainNotify();
      const { notifyQueue } =
        await import('@/app/lib/supply-chain/notify-queue');
      await notifyQueue.obliterate({ force: true }).catch(() => undefined);
      await notifyQueue.close();
      browser?.close();
      await web?.close();
      pub?.disconnect();
      sub?.disconnect();
      if (db) {
        await db.auditLog.deleteMany({ where: { action: ACTION } });
        await db.team.delete({ where: { id: teamId } });
        await db.user.deleteMany({ where: { id: userId } });
        await db.$disconnect();
      }
    });

    const newAudit = async (projectId: string) =>
      db.auditLog.create({
        data: {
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
          },
        },
      });

    it('delivers through the real queue and worker: e-mail, and the in-app event reaches a browser on another server', async () => {
      const project = await db.supplyChainProject.create({
        data: { teamId, name: 'rds-a', slug: `rds-a-${stamp}` },
      });
      sendEmail = vi
        .spyOn(EmailService, 'sendEmail')
        .mockResolvedValue({ success: true });
      delete (globalThis as { io?: unknown }).io; // the worker process has none
      const worker = await import('@/app/workers/supply-chain-notify-worker');
      await worker.startSupplyChainNotify();
      const { addNotifyJob } =
        await import('@/app/lib/supply-chain/notify-queue');
      const row = await newAudit(project.id);

      await addNotifyJob(row.id);
      await addNotifyJob(row.id); // the same id: still one job

      await vi.waitFor(() => expect(received).toHaveLength(1), {
        timeout: 10_000,
      });
      await vi.waitFor(
        async () =>
          expect(
            (
              (await db.auditLog.findUnique({ where: { id: row.id } }))!
                .details as any
            ).delivered
          ).toBe(true),
        { timeout: 10_000 }
      );
      // The browser is only told to read again: the notification itself is the stored row
      const stored = await db.userNotification.findFirstOrThrow({
        where: { userId, dedupeKey: row.id },
      });
      expect(received[0]).toEqual({ kind: 'user-notification', id: stored.id });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      sendEmail.mockRestore();
    }, 30_000);

    it('retries with backoff and keeps the job as failed (the DLQ) when every attempt fails', async () => {
      const project = await db.supplyChainProject.create({
        data: { teamId, name: 'rds-b', slug: `rds-b-${stamp}` },
      });
      sendEmail = vi
        .spyOn(EmailService, 'sendEmail')
        .mockResolvedValue({ success: false, error: 'smtp down' });
      const { addNotifyJob, notifyQueue } =
        await import('@/app/lib/supply-chain/notify-queue');
      const row = await newAudit(project.id);

      await addNotifyJob(row.id);

      await vi.waitFor(
        async () =>
          expect(await notifyQueue.getFailedCount()).toBeGreaterThanOrEqual(1),
        { timeout: 15_000 }
      );
      const job = await notifyQueue.getJob(row.id);
      expect(job?.attemptsMade).toBe(5);
      expect(sendEmail).toHaveBeenCalledTimes(5);
      const details = (await db.auditLog.findUnique({ where: { id: row.id } }))!
        .details as any;
      expect(details).toMatchObject({
        delivered: false,
        deliveryFailed: true,
        failedTargets: [`${userId}:email`],
      });
      expect(details.deliveredTargets).toEqual([`${userId}:in_app`]); // the in-app event was not sent again
      sendEmail.mockRestore();
    }, 30_000);
  }
);

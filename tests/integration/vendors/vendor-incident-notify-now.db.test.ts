// @vitest-environment node
/**
 * A manual `suspected` incident reaches the teams without waiting for the 30-minute run (ADR-0024, 2026-11-18): the
 * registration answers how the teams will be told, and the notify-only run creates and delivers the notices without
 * reading feeds or news, for the teams that use the vendor only. Redis is unreachable here, so the registration falls
 * back to the regular run (`scheduled`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)(
  'manual incident: the notice run right after registration',
  () => {
    let db: PrismaClient;
    let route: { POST: Handler };
    let worker: typeof import('@/app/workers/vendor-incident-worker');
    const stamp = `${Date.now()}`;
    const users: Record<string, { id: string; jwt: string }> = {};
    const teams: string[] = [];
    let vendorId = '';
    let otherVendorId = '';
    const call = callerFor(users, { clientIp: '198.51.100.81' });
    const register = (body: Record<string, unknown>) =>
      call(route.POST, 'POST', '/api/admin/vendor-incidents', {
        as: 'super',
        body: {
          vendorId,
          title: 'Acme key leak',
          sourceUrl: 'https://acme-now.example/post',
          publishedAt: new Date(Date.now() - 60_000).toISOString(),
          confidence: 'suspected',
          ...body,
        },
      });
    const env = (over: Record<string, string> = {}) => {
      const saved = { ...process.env };
      Object.assign(process.env, over);
      return () => {
        for (const k of Object.keys(over)) delete process.env[k];
        Object.assign(process.env, saved);
      };
    };

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      delete process.env['UNIFIED_RATE_LIMITING'];
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      route = await import('@/app/api/admin/vendor-incidents/route');
      worker = await import('@/app/workers/vendor-incident-worker');
      const team = async (name: string) => {
        const t = await db.team.create({
          data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
        });
        teams.push(t.id);
        return t.id;
      };
      const teamA = await team('vnn-a');
      const teamB = await team('vnn-b');
      const person = async (
        name: string,
        teamId: string,
        globalRole: 'USER' | 'SUPER_ADMIN'
      ) => {
        const u = await db.user.create({
          data: {
            email: `${name}-vnn-${stamp}@example.test`,
            passwordHash: 'x',
            name,
            role: globalRole,
            emailVerified: true,
          },
        });
        await db.teamMember.create({
          data: { userId: u.id, teamId, role: 'OWNER' },
        });
        users[name] = {
          id: u.id,
          jwt: signAccessToken({ sub: u.id, email: u.email, role: globalRole }),
        };
      };
      await person('super', teamB, 'SUPER_ADMIN');
      await person('ownerA', teamA, 'USER');
      await person('ownerB', teamB, 'USER');
      vendorId = (
        await db.saasVendor.create({
          data: {
            slug: `acme-now-${stamp}`,
            displayName: 'Acme Now',
            aliases: ['Acme Now'],
            domains: ['acme-now.example'],
            sources: [],
            revokePlaybook: [{ text: 'Rotate the Acme Now key' }],
          },
        })
      ).id;
      otherVendorId = (
        await db.saasVendor.create({
          data: {
            slug: `other-now-${stamp}`,
            displayName: 'Other Now',
            aliases: ['Other Now'],
            domains: ['other-now.example'],
            sources: [],
            revokePlaybook: [],
          },
        })
      ).id;
      await db.teamVendor.createMany({
        data: [
          { teamId: teamA, vendorId },
          { teamId: teamB, vendorId: otherVendorId },
        ],
      });
    });

    afterAll(async () => {
      const userIds = Object.values(users).map(u => u.id);
      await db.userNotification.deleteMany({
        where: { userId: { in: userIds } },
      });
      await db.teamIncidentNotice.deleteMany({
        where: { teamId: { in: teams } },
      });
      await db.vendorIncident.deleteMany({
        where: { vendorId: { in: [vendorId, otherVendorId] } },
      });
      await db.teamVendor.deleteMany({ where: { teamId: { in: teams } } });
      await db.saasVendor.deleteMany({
        where: { id: { in: [vendorId, otherVendorId] } },
      });
      await db.auditLog.deleteMany({ where: { userId: { in: userIds } } });
      await db.team.deleteMany({ where: { id: { in: teams } } });
      await db.user.deleteMany({ where: { id: { in: userIds } } });
      await db.$disconnect();
    });

    it('says "disabled" while the job is off, and puts nothing on the queue', async () => {
      const restore = env({ VENDOR_INCIDENT_JOB_ENABLED: 'false' });
      try {
        const res = await register({ title: 'off' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          willNotify: true,
          notify: 'disabled',
        });
      } finally {
        restore();
      }
    });

    it('says "too-old" for an incident published more than 14 days ago', async () => {
      const restore = env({ VENDOR_INCIDENT_JOB_ENABLED: 'true' });
      try {
        const res = await register({
          title: 'old',
          publishedAt: new Date(Date.now() - 20 * DAY).toISOString(),
        });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          willNotify: false,
          notify: 'too-old',
        });
      } finally {
        restore();
      }
    });

    it('falls back to the regular run when the queue cannot be reached, still 201', async () => {
      const restore = env({
        VENDOR_INCIDENT_JOB_ENABLED: 'true',
        REDIS_URL: 'redis://127.0.0.1:1',
      });
      try {
        const res = await register({ title: 'no redis' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          willNotify: true,
          notify: 'scheduled',
        });
      } finally {
        restore();
      }
    }, 20_000);

    it('the notify-only run creates the notice for the teams that use the vendor, without feeds or news', async () => {
      const ingestFeeds = vi.fn();
      const ingestNews = vi.fn();
      const signal = vi.fn(async () => undefined);
      const summary = await worker.processVendorIncidentJob(
        {
          VENDOR_INCIDENT_JOB_ENABLED: 'true',
          VENDOR_INCIDENT_FETCH_ENABLED: 'true',
        } as NodeJS.ProcessEnv,
        {
          db,
          ingestFeeds: ingestFeeds as never,
          ingestNews: ingestNews as never,
          notifyDeps: {
            sendEmail: vi.fn(async () => ({ success: true })) as never,
            signal: signal as never,
          },
        },
        'notify'
      );
      expect(ingestFeeds).not.toHaveBeenCalled();
      expect(ingestNews).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ stages: 'notify', fetch: false });
      const notices = await db.teamIncidentNotice.findMany({
        where: { teamId: { in: teams } },
        include: { incident: { select: { vendorId: true } } },
      });
      expect(notices.length).toBeGreaterThan(0);
      expect(notices.every(n => n.incident.vendorId === vendorId)).toBe(true);
      expect(new Set(notices.map(n => n.teamId))).toEqual(new Set([teams[0]]));
      const inApp = await db.userNotification.findMany({
        where: {
          userId: users['ownerA']!.id,
          type: 'vendor.incident.detected',
        },
      });
      expect(inApp.length).toBeGreaterThan(0);
      expect(
        await db.userNotification.count({
          where: {
            userId: users['ownerB']!.id,
            type: 'vendor.incident.detected',
          },
        })
      ).toBe(0);
    });

    it('a notify-only run that loses the lock fails (so BullMQ tries it again); a regular run skips (CRO-2)', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const holder = worker.withAdvisoryLock(
        db,
        worker.VENDOR_INCIDENT_LOCK_KEY,
        () => gate.then(() => 'held')
      );
      await new Promise(resolve => setTimeout(resolve, 200));
      const on = { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv;
      try {
        await expect(
          worker.processVendorIncidentJob(on, { db }, 'notify')
        ).rejects.toThrow(/holds the lock/);
        expect(await worker.processVendorIncidentJob(on, { db })).toEqual({
          skipped: 'locked',
        });
      } finally {
        release();
        await holder;
      }
    });
  }
);

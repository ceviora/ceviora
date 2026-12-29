// @vitest-environment node
/**
 * ADR-0031: the e-mail switch of the settings screen against a real PostgreSQL. A person whose saved EMAIL row is off
 * gets no e-mail of a confirmed vendor incident or a malicious finding; a person with no row, or with an enabled row,
 * does; when the preferences cannot be read the mail is sent; the e-mail of a suspicious submission is sent whatever
 * the row says. In-app notifications are never touched by the switch. SMTP is a spy and Socket.IO a stub.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/t DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/email-preference.db.test.ts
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
import { EmailService } from '@/app/lib/services/email';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const SINCE = '2026-01-01T00:00:00.000Z';

describe.skipIf(!url)('e-mail switch (ADR-0031)', () => {
  let db: PrismaClient;
  let notify: typeof import('@/app/lib/vendors/notify');
  let findings: typeof import('@/app/lib/supply-chain/finding-delivery');
  let suspicious: typeof import('@/app/lib/supply-chain/suspicious-delivery');

  const stamp = `${Date.now()}`;
  const ids: Record<string, string> = {};
  let teamId: string;
  let vendorId: string;
  let sendEmail: ReturnType<typeof vi.spyOn>;
  const mailTo = () =>
    sendEmail.mock.calls
      .map(c => (c[0] as { to: string }).to)
      .filter(to => to.endsWith(`-${stamp}@example.test`))
      .sort();
  const address = (name: string) => `${name}-${stamp}@example.test`;
  const everyone = [address('admin'), address('keen'), address('owner')].sort();
  const saved: Record<string, string | undefined> = {};

  const inApp = (name: string, type: string) =>
    db.userNotification.count({ where: { userId: ids[name]!, type } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    notify = await import('@/app/lib/vendors/notify');
    findings = await import('@/app/lib/supply-chain/finding-delivery');
    suspicious = await import('@/app/lib/supply-chain/suspicious-delivery');

    teamId = (
      await db.team.create({
        data: { name: `ep-${stamp}`, slug: `ep-${stamp}` },
      })
    ).id;
    const user = async (name: string, role: 'OWNER' | 'ADMIN') => {
      const u = await db.user.create({
        data: {
          email: address(name),
          passwordHash: 'x',
          name,
          emailVerified: true,
        },
      });
      await db.teamMember.create({ data: { userId: u.id, teamId, role } });
      ids[name] = u.id;
    };
    await user('owner', 'OWNER'); // saved EMAIL row: off
    await user('admin', 'ADMIN'); // no row
    await user('keen', 'ADMIN'); // saved EMAIL row: on
    await db.notificationSetting.createMany({
      data: [
        {
          userId: ids['owner']!,
          channel: 'EMAIL',
          isEnabled: false,
          settings: {},
        },
        {
          userId: ids['keen']!,
          channel: 'EMAIL',
          isEnabled: true,
          settings: {},
        },
        // another channel switched off says nothing about e-mail
        {
          userId: ids['admin']!,
          channel: 'SLACK',
          isEnabled: false,
          settings: {},
        },
      ],
    });
    vendorId = (
      await db.saasVendor.create({
        data: {
          slug: `ep-${stamp}`,
          displayName: 'EpAcme',
          aliases: ['EpAcme'],
          domains: ['blog.example.com'],
          sources: [],
          revokePlaybook: [],
        },
      })
    ).id;
  });

  beforeEach(() => {
    sendEmail = vi
      .spyOn(EmailService, 'sendEmail')
      .mockResolvedValue({ success: true });
    (globalThis as { io?: unknown }).io = {
      to: () => ({ emit: () => undefined }),
    };
    for (const key of [
      'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED',
      'SUPPLY_CHAIN_FINDING_NOTIFY_SINCE',
    ])
      saved[key] = process.env[key];
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'] = 'true';
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'] = SINCE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { io?: unknown }).io;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.teamIncidentNotice.deleteMany({ where: { teamId } });
    await db.vendorIncident.deleteMany({ where: { vendorId } });
    await db.teamVendor.deleteMany({ where: { vendorId } });
    await db.saasVendor.delete({ where: { id: vendorId } });
    await db.team.delete({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { email: { endsWith: `-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  describe('confirmed vendor incident', () => {
    const run = async () => {
      await db.teamVendor.create({ data: { teamId, vendorId } });
      await db.vendorIncident.create({
        data: {
          vendorId,
          sourceKind: 'vendor_official',
          sourceKey: `k-${Math.random()}`,
          sourceUrl: 'https://blog.example.com/p',
          title: 'EpAcme confirms unauthorized access',
          publishedAt: new Date(now.getTime() - DAY),
          confidence: 'confirmed',
        } as never,
      });
      await notify.createPendingNotices(db, now);
      return notify.deliverPendingNotices(db, {
        now,
        sendEmail: sendEmail as never,
        signal: vi.fn(async () => undefined) as never,
      });
    };
    const cleanup = async () => {
      await db.teamIncidentNotice.deleteMany({ where: { teamId } });
      await db.vendorIncident.deleteMany({ where: { vendorId } });
      await db.teamVendor.deleteMany({ where: { vendorId } });
      await db.userNotification.deleteMany({
        where: { userId: { in: Object.values(ids) } },
      });
    };
    afterEach(cleanup);

    it('does not mail a person whose saved e-mail row is off; a person with no row or an enabled row gets it; in-app reaches all', async () => {
      const result = await run();
      expect(result).toMatchObject({ delivered: 1, incomplete: 0 });
      expect(mailTo()).toEqual([address('admin'), address('keen')].sort());
      for (const name of ['owner', 'admin', 'keen'])
        expect(await inApp(name, 'vendor.incident.detected')).toBe(1);
    });

    it('sends to everyone when the preferences cannot be read', async () => {
      vi.spyOn(db.notificationSetting, 'findMany').mockRejectedValue(
        new Error('read failed')
      );
      const result = await run();
      expect(result).toMatchObject({ delivered: 1, incomplete: 0 });
      expect(mailTo()).toEqual(everyone);
    });
  });

  describe('malicious finding', () => {
    const newFinding = async () => {
      const project = await db.supplyChainProject.create({
        data: {
          teamId,
          name: `ep${Math.random()}`,
          slug: `ep-${Math.random()}`,
        },
      });
      const advisoryId = `EP-${stamp}-${Math.random()}`;
      await db.osvAdvisory.create({
        data: {
          id: advisoryId,
          modified: new Date(),
          isMalicious: true,
          aliases: [],
          summary: 'compromised',
          raw: {},
        },
      });
      await db.projectFinding.create({
        data: {
          projectId: project.id,
          advisoryId,
          ecosystem: 'npm',
          name: 'pkg',
          version: '1.0.0',
          isMalicious: true,
          openedAt: new Date(Date.now() - 1000),
        },
      });
      return { projectId: project.id, advisoryId };
    };
    const deliver = (projectId: string) =>
      findings.deliverFindings(db, projectId, { finalAttempt: false });
    const created: string[] = [];
    afterEach(async () => {
      await db.userNotification.deleteMany({
        where: { userId: { in: Object.values(ids) } },
      });
      await db.projectFinding.deleteMany({
        where: { advisoryId: { in: created } },
      });
      await db.osvAdvisory.deleteMany({ where: { id: { in: created } } });
      created.length = 0;
    });

    it('does not mail a person whose saved e-mail row is off; the others get it; in-app reaches all', async () => {
      const f = await newFinding();
      created.push(f.advisoryId);
      await deliver(f.projectId);
      expect(mailTo()).toEqual([address('admin'), address('keen')].sort());
      for (const name of ['owner', 'admin', 'keen'])
        expect(await inApp(name, 'supply_chain.finding.detected')).toBe(1);
    });

    it('sends to everyone when the preferences cannot be read', async () => {
      const f = await newFinding();
      created.push(f.advisoryId);
      vi.spyOn(db.notificationSetting, 'findMany').mockRejectedValue(
        new Error('read failed')
      );
      await deliver(f.projectId);
      expect(mailTo()).toEqual(everyone);
    });
  });

  describe('suspicious submission', () => {
    it('is mailed to everyone, whatever the saved e-mail row says', async () => {
      const project = await db.supplyChainProject.create({
        data: {
          teamId,
          name: `eps${Math.random()}`,
          slug: `eps-${Math.random()}`,
        },
      });
      const row = await db.auditLog.create({
        data: {
          action: 'supply_chain.submission.suspicious',
          resource: 'supply_chain_project',
          resourceId: project.id,
          details: {
            projectId: project.id,
            ref: 'main',
            kind: 'new-ref',
            scope: 'default',
            currentCount: 1,
            notify: true,
          },
        },
      });
      try {
        const outcome = await suspicious.deliverSuspicious(db, row.id, {
          finalAttempt: false,
        });
        expect(outcome).toBe('delivered');
        expect(mailTo()).toEqual(everyone);
      } finally {
        await db.userNotification.deleteMany({
          where: { userId: { in: Object.values(ids) } },
        });
        await db.auditLog.delete({ where: { id: row.id } });
      }
    });
  });
});

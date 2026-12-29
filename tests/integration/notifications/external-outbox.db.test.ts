// @vitest-environment node
/**
 * ADR-0031 section 4 (PR-B): the outbox of the Slack and webhook notifications against a real PostgreSQL. Only the
 * enabled Slack / webhook settings of the active OWNER and ADMIN of the incident's team become rows; two admins with
 * the same URL are one row; a second run adds nothing; no URL is in a row; with the flag off nothing is written.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/t DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/external-outbox.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { externalNotifyTotal } from '@/app/lib/notifications/external-metrics';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];
const ON = { EXTERNAL_NOTIFY_ENABLED: 'true' } as NodeJS.ProcessEnv;
const SLACK_SHARED = 'https://hooks.slack.com/services/T000/B000/SHAREDsecret1';
const SLACK_OWN = 'https://hooks.slack.com/services/T000/B000/OWNERsecret22';
const HOOK = 'https://hooks.example.com/ceviora?token=wh-secret-1234';
const SECRETS = [
  'SHAREDsecret1',
  'OWNERsecret22',
  'wh-secret-1234',
  'hooks.example.com/ceviora',
];

describe.skipIf(!url)(
  'external notification outbox (ADR-0031 section 4)',
  () => {
    let db: PrismaClient;
    let outbox: typeof import('@/app/lib/notifications/external-outbox');
    const stamp = `${Date.now()}`;
    const ids: Record<string, string> = {};
    let teamId: string;
    let otherTeamId: string;
    const queue = { addBulk: async () => [] };
    const notification = (key: string) => ({
      teamId,
      incidentKey: `it-${stamp}-${key}`,
      type: 'supply_chain.finding.detected' as const,
      severity: 'HIGH' as const,
      title: 'Compromised dependency (web)',
      text: 'Found 1 compromised version.',
      path: '/dashboard/projects/p1',
      data: { projectId: 'p1' },
    });
    const rowsOf = (key: string) =>
      db.notificationLog.findMany({
        where: { alertId: `it-${stamp}-${key}` },
        orderBy: { id: 'asc' },
      });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      outbox = await import('@/app/lib/notifications/external-outbox');

      teamId = (
        await db.team.create({
          data: { name: `eo-${stamp}`, slug: `eo-${stamp}` },
        })
      ).id;
      otherTeamId = (
        await db.team.create({
          data: { name: `eo2-${stamp}`, slug: `eo2-${stamp}` },
        })
      ).id;
      const person = async (
        name: string,
        team: string,
        role: 'OWNER' | 'ADMIN' | 'MEMBER',
        deleted = false,
        leftAt: Date | null = null
      ) => {
        const u = await db.user.create({
          data: {
            email: `${name}-${stamp}@example.test`,
            passwordHash: 'x',
            name,
            ...(deleted && { deletedAt: new Date() }),
          },
        });
        await db.teamMember.create({
          data: { userId: u.id, teamId: team, role, leftAt },
        });
        ids[name] = u.id;
      };
      await person('owner', teamId, 'OWNER');
      await person('admin', teamId, 'ADMIN');
      await person('admin2', teamId, 'ADMIN');
      await person('member', teamId, 'MEMBER');
      await person('gone', teamId, 'ADMIN', true);
      await person('off', teamId, 'ADMIN');
      await person('other', otherTeamId, 'ADMIN');
      // an ADMIN who left the team
      await person('left', teamId, 'ADMIN', false, new Date());
      // a MEMBER of this team who is an ADMIN of another team: the role in THIS team decides
      await person('split', teamId, 'MEMBER');
      await db.teamMember.create({
        data: { userId: ids['split']!, teamId: otherTeamId, role: 'ADMIN' },
      });

      const setting = (
        name: string,
        channel: 'SLACK' | 'WEBHOOK',
        value: string,
        isEnabled = true
      ) => ({
        userId: ids[name]!,
        channel,
        isEnabled,
        settings: { [channel === 'SLACK' ? 'webhookUrl' : 'url']: value },
      });
      await db.notificationSetting.createMany({
        data: [
          setting('owner', 'SLACK', SLACK_OWN),
          setting('admin', 'SLACK', SLACK_SHARED),
          setting('admin2', 'SLACK', SLACK_SHARED), // the same URL as admin: one row
          setting('admin', 'WEBHOOK', HOOK),
          setting(
            'member',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/MEMBERsecret3'
          ),
          setting(
            'left',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/LEFTsecret7777'
          ),
          setting(
            'split',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/SPLITsecret888'
          ),
          setting(
            'gone',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/GONEsecret444'
          ),
          setting(
            'off',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/OFFsecret5555',
            false
          ),
          setting(
            'other',
            'SLACK',
            'https://hooks.slack.com/services/T000/B000/OTHERsecret66'
          ),
        ],
      });
    });

    afterAll(async () => {
      if (!db) return;
      await db.notificationLog.deleteMany({
        where: { alertId: { startsWith: `it-${stamp}-` } },
      });
      await db.team.deleteMany({
        where: { id: { in: [teamId, otherTeamId] } },
      });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    });

    it('writes a row only for the enabled Slack and webhook settings of the active OWNER and ADMIN of the team', async () => {
      const result = await outbox.enqueueExternalNotifications(
        db,
        notification('who'),
        {
          queue,
          env: ON,
        }
      );
      expect(result).toEqual({ added: 3, existing: 0 });
      const rows = await rowsOf('who');
      expect(rows).toHaveLength(3);
      // not a MEMBER, a deleted user, a disabled setting, or another team's admin
      const settingUsers = await db.notificationSetting.findMany({
        where: { id: { in: rows.map(r => r.settingId) } },
        select: { userId: true, channel: true },
      });
      const nameOf = (userId: string) =>
        Object.entries(ids).find(([, id]) => id === userId)![0];
      // of the two settings with the shared URL the row points at the first by setting id (a uuid: either person)
      const shared = await db.notificationSetting.findMany({
        where: {
          userId: { in: [ids['admin']!, ids['admin2']!] },
          channel: 'SLACK',
        },
        orderBy: { id: 'asc' },
      });
      const sharedOwner = nameOf(shared[0]!.userId);
      expect(
        settingUsers.map(s => `${nameOf(s.userId)}:${s.channel}`).sort()
      ).toEqual(
        [`${sharedOwner}:SLACK`, 'admin:WEBHOOK', 'owner:SLACK'].sort()
      );
      expect(rows.every(r => r.status === 'PENDING' && r.attempts === 0)).toBe(
        true
      );
    });

    it('is one row for the same URL saved by two admins, and a second run adds no row', async () => {
      const key = 'same';
      await outbox.enqueueExternalNotifications(db, notification(key), {
        queue,
        env: ON,
      });
      const first = await rowsOf(key);
      expect(
        first.filter(
          r => r.channel === 'SLACK' && r.recipient.endsWith('…ret1')
        )
      ).toHaveLength(1);
      const again = await outbox.enqueueExternalNotifications(
        db,
        notification(key),
        {
          queue,
          env: ON,
        }
      );
      expect(again).toEqual({ added: 0, existing: 3 });
      const second = await rowsOf(key);
      expect(second.map(r => r.id)).toEqual(first.map(r => r.id));
    });

    it('keeps every URL out of recipient, content and subject', async () => {
      await outbox.enqueueExternalNotifications(db, notification('secret'), {
        queue,
        env: ON,
      });
      for (const row of await rowsOf('secret')) {
        const kept = JSON.stringify([
          row.recipient,
          row.content,
          row.subject,
          row.errorMessage,
        ]);
        for (const secret of SECRETS) expect(kept).not.toContain(secret);
        expect(row.recipient).toMatch(/…[A-Za-z0-9]{4}$/);
        expect(JSON.parse(row.content)).toMatchObject({ v: 1 });
      }
    });

    it('writes nothing while the flag is off', async () => {
      for (const env of [
        {},
        { EXTERNAL_NOTIFY_ENABLED: 'false' },
      ] as NodeJS.ProcessEnv[]) {
        const result = await outbox.enqueueExternalNotifications(
          db,
          notification('off'),
          {
            queue,
            env,
          }
        );
        expect(result).toEqual({ added: 0, existing: 0 });
      }
      expect(await rowsOf('off')).toHaveLength(0);
    });

    it('two producers running at the same time end with one row per destination and no error', async () => {
      // a barrier on the read of existing rows: the 3 producers all read before any of them inserts, so their inserts
      // really meet in the database and only skipDuplicates keeps them from failing (#385 CRO-8)
      let arrived = 0;
      let release: () => void = () => undefined;
      const allRead = new Promise<void>(resolve => (release = resolve));
      const raced = new Proxy(db, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== 'notificationLog') return value;
          return new Proxy(value, {
            get(log, name, logReceiver) {
              const fn = Reflect.get(log, name, logReceiver);
              if (name !== 'findMany') return fn;
              return async (...args: unknown[]) => {
                const found = await fn.apply(log, args);
                arrived += 1;
                if (arrived === 3) release();
                await allRead;
                return found;
              };
            },
          });
        },
      });
      const run = () =>
        outbox.enqueueExternalNotifications(raced, notification('race'), {
          queue,
          env: ON,
        });
      const failed = async () =>
        (await externalNotifyTotal.get()).values.find(
          v =>
            v.labels['channel'] === 'other' &&
            v.labels['outcome'] === 'producer_failed'
        )?.value ?? 0;
      const before = await failed();
      const results = await Promise.all([run(), run(), run()]);
      // none of them failed: each saw all 3 destinations, as added or as already there
      for (const result of results)
        expect(result.added + result.existing).toBe(3);
      // and they did race: every producer read the rows before any insert
      expect(arrived).toBe(3);
      expect(await failed()).toBe(before);
      expect(await rowsOf('race')).toHaveLength(3);
    });
  }
);

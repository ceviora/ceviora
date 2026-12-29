// @vitest-environment node
/**
 * ADR-0031 section 4 (PR-B): the three delivery paths (vendor notice, finding, suspicious submission) add the outbox
 * rows of the incident after their required sends and before their completion mark, and what they already did
 * (the required sends, the in-app rows, the completion mark) does not change. The paths run for real on a fake
 * database; only `enqueueExternalNotifications` is watched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.hoisted(() => vi.fn());
const order = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock('@/app/lib/notifications/external-outbox', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/notifications/external-outbox')
  >()),
  enqueueExternalNotifications: enqueue,
}));
vi.mock('@/app/lib/supply-chain/in-app-emitter', () => ({
  emitToUserAnyProcess: vi.fn(async () => undefined),
  closeInAppEmitter: vi.fn(async () => undefined),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { deliverPendingNotices } from '@/app/lib/vendors/notify';
import { deliverFindings } from '@/app/lib/supply-chain/finding-delivery';
import { deliverSuspicious } from '@/app/lib/supply-chain/suspicious-delivery';
import {
  FINDING_NOTIFICATION_TYPE,
  SUSPICIOUS_NOTIFICATION_TYPE,
  VENDOR_INCIDENT_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';
import { SUSPICIOUS_ACTION } from '@/app/lib/supply-chain/suspicious';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const users = [
  { id: 'u-owner', email: 'o@example.test', emailVerified: true },
  { id: 'u-admin', email: 'a@example.test', emailVerified: true },
];

/** The in-app save of `saveUserNotification`, shared by the fakes */
const userNotification = () => ({
  createMany: vi.fn(async () => {
    order.events.push('in-app');
    return { count: 1 };
  }),
  findUniqueOrThrow: vi.fn(async () => ({ id: 'n1', createdAt: NOW })),
  findUnique: vi.fn(async () => null),
});

beforeEach(() => {
  enqueue.mockReset();
  enqueue.mockImplementation(async () => {
    order.events.push('external');
    return { added: 0, existing: 0 };
  });
  order.events.length = 0;
  vi.unstubAllEnvs();
});

describe('vendor notice', () => {
  const incident = {
    id: 'inc1',
    vendorId: 'v1',
    title: 'Breach',
    sourceUrl: 'https://vendor.example.com/notice',
    confidence: 'confirmed' as 'confirmed' | 'suspected',
    vendor: {
      displayName: 'Acme',
      domains: ['vendor.example.com'],
      revokePlaybook: [],
    },
  };
  function db(confidence: 'confirmed' | 'suspected') {
    return {
      teamIncidentNotice: {
        findMany: vi.fn(async (args: { where: object }) =>
          'OR' in args.where
            ? []
            : [
                {
                  id: 'n1',
                  createdAt: NOW,
                  teamId: 't1',
                  incident: { ...incident, confidence },
                },
              ]
        ),
        updateMany: vi.fn(async () => {
          order.events.push('mark');
          return { count: 1 };
        }),
      },
      teamVendor: { findFirst: vi.fn(async () => ({ id: 'tv1' })) },
      teamMember: {
        findMany: vi.fn(async () => [
          { role: 'OWNER', user: users[0] },
          { role: 'ADMIN', user: users[1] },
        ]),
      },
      auditLog: {
        create: vi.fn(async () => ({})),
        findUniqueOrThrow: vi.fn(async () => ({
          action: 'vendor.incident.notice',
          resourceId: 'n1',
          details: {
            teamId: 't1',
            incidentId: 'inc1',
            deliveredTargets: [],
            delivered: false,
          },
        })),
      },
      notificationSetting: { findMany: vi.fn(async () => []) },
      userNotification: userNotification(),
      $executeRaw: vi.fn(async () => 1),
    };
  }
  const deps = {
    now: NOW,
    sendEmail: vi.fn(async () => {
      order.events.push('email');
      return { success: true };
    }),
    signal: vi.fn(async () => undefined),
  };

  it('adds the rows of the notice after the required sends and before the completion mark', async () => {
    const result = await deliverPendingNotices(db('confirmed') as never, deps);
    expect(result).toMatchObject({ delivered: 1, incomplete: 0 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, n] = enqueue.mock.calls[0]!;
    expect(n).toMatchObject({
      teamId: 't1',
      incidentKey: 'vendor-notice-n1',
      type: VENDOR_INCIDENT_NOTIFICATION_TYPE,
      severity: 'HIGH',
      path: '/dashboard/vendors?team=t1&incident=inc1',
      data: { teamId: 't1', incidentId: 'inc1' },
    });
    expect(n.title).toContain('Acme');
    const last = (e: string) => order.events.lastIndexOf(e);
    expect(order.events.indexOf('external')).toBeGreaterThan(last('email'));
    expect(order.events.indexOf('external')).toBeGreaterThan(last('in-app'));
    expect(order.events.indexOf('external')).toBeLessThan(
      order.events.indexOf('mark')
    );
  });

  it('adds the rows also on a run in which a required send failed (the rows are not held back by it)', async () => {
    const failing = {
      ...deps,
      sendEmail: vi.fn(async () => ({ success: false, error: 'smtp down' })),
    };
    const result = await deliverPendingNotices(
      db('confirmed') as never,
      failing
    );
    expect(result).toMatchObject({ delivered: 0, incomplete: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![1]).toMatchObject({
      incidentKey: 'vendor-notice-n1',
    });
  });

  it('a suspected incident goes out with the lower severity (the in-app words are the same)', async () => {
    await deliverPendingNotices(db('suspected') as never, deps);
    expect(enqueue.mock.calls[0]![1]).toMatchObject({ severity: 'MEDIUM' });
  });

  it('adds the same incident key on a second run (the rows are deduplicated by the outbox)', async () => {
    await deliverPendingNotices(db('confirmed') as never, deps);
    await deliverPendingNotices(db('confirmed') as never, deps);
    expect(enqueue.mock.calls.map(c => c[1].incidentKey)).toEqual([
      'vendor-notice-n1',
      'vendor-notice-n1',
    ]);
  });

  it('does not change what the path does when the flag is off (the real producer asks nothing)', async () => {
    // the real producer, with no database access at all while the flag is off
    const real = await vi.importActual<
      typeof import('@/app/lib/notifications/external-outbox')
    >('@/app/lib/notifications/external-outbox');
    enqueue.mockImplementation(real.enqueueExternalNotifications as never);
    const database = db('confirmed');
    const result = await deliverPendingNotices(database as never, deps);
    expect(result).toMatchObject({ delivered: 1 });
    expect(database.notificationSetting.findMany).toHaveBeenCalledTimes(1); // the e-mail switch only
  });
});

describe('finding', () => {
  const row = {
    id: 'f1',
    advisoryId: 'MAL-1',
    ecosystem: 'npm',
    name: 'left-pad',
    version: '1.0.0',
    isMalicious: true,
    openedAt: new Date('2026-11-30T00:00:00.000Z'),
    summary: 'bad',
  };
  function db() {
    const sql = (strings: TemplateStringsArray) => strings.join('?');
    const query = vi.fn(async (strings: TemplateStringsArray) => {
      const text = sql(strings);
      if (text.includes('pg_try_advisory_xact_lock')) return [{ locked: true }];
      if (text.includes('FROM project_findings f')) return [row];
      if (text.includes('count(DISTINCT')) return [{ count: 0 }];
      return [];
    });
    const base = {
      $queryRaw: query,
      $executeRaw: vi.fn(async () => {
        order.events.push('mark');
        return 1;
      }),
      supplyChainProject: {
        findFirst: vi.fn(async () => ({
          name: 'web',
          team: {
            id: 't9',
            members: users.map(user => ({ user })),
          },
        })),
      },
      notificationSetting: { findMany: vi.fn(async () => []) },
      userNotification: userNotification(),
      auditLog: { create: vi.fn(async () => ({})) },
    };
    return {
      ...base,
      $transaction: vi.fn(async (fn: (tx: typeof base) => unknown) => fn(base)),
    };
  }

  it('adds the rows of the set after the in-app rows and before notifiedAt is set', async () => {
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'true');
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', '2026-01-01T00:00:00Z');
    const { EmailService } = await import('@/app/lib/services/email');
    vi.spyOn(EmailService, 'sendEmail').mockImplementation(async () => {
      order.events.push('email');
      return { success: true } as never;
    });
    const outcome = await deliverFindings(db() as never, 'p1', {
      finalAttempt: false,
      now: NOW,
    });
    expect(outcome).toMatchObject({ status: 'done', malicious: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, n] = enqueue.mock.calls[0]!;
    expect(n).toMatchObject({
      teamId: 't9',
      type: FINDING_NOTIFICATION_TYPE,
      severity: 'CRITICAL',
      path: '/dashboard/projects/p1',
      data: { projectId: 'p1' },
    });
    expect(n.incidentKey).toMatch(/^finding-p1-m-[0-9a-f]{32}$/);
    expect(order.events.indexOf('external')).toBeGreaterThan(
      order.events.lastIndexOf('in-app')
    );
    expect(order.events.indexOf('external')).toBeLessThan(
      order.events.indexOf('mark')
    );
  });
});

describe('suspicious submission', () => {
  function db() {
    return {
      auditLog: {
        findUnique: vi.fn(async () => ({
          id: 'a1',
          action: SUSPICIOUS_ACTION,
          createdAt: NOW,
          details: {
            projectId: 'p1',
            kind: 'new-ref',
            scope: 'default',
            ref: 'main',
            notify: true,
          },
        })),
        findMany: vi.fn(async () => []),
      },
      supplyChainProject: {
        findFirst: vi.fn(async () => ({
          name: 'web',
          team: { id: 't7', members: users.map(user => ({ user })) },
        })),
      },
      userNotification: userNotification(),
      $executeRaw: vi.fn(
        async (_strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            values.some(
              v => typeof v === 'string' && v.includes('"delivered":true')
            )
          )
            order.events.push('mark');
          return 1;
        }
      ),
    };
  }

  it('adds the rows of the submission after the required sends and before the completion mark', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    vi.spyOn(EmailService, 'sendEmail').mockImplementation(async () => {
      order.events.push('email');
      return { success: true } as never;
    });
    const outcome = await deliverSuspicious(db() as never, 'a1', {
      finalAttempt: false,
    });
    expect(outcome).toBe('delivered');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![1]).toMatchObject({
      teamId: 't7',
      incidentKey: 'suspicious-a1',
      type: SUSPICIOUS_NOTIFICATION_TYPE,
      severity: 'HIGH',
      data: { projectId: 'p1', auditId: 'a1' },
    });
    const external = order.events.indexOf('external');
    expect(external).toBeGreaterThan(order.events.lastIndexOf('email'));
    expect(external).toBeGreaterThan(order.events.lastIndexOf('in-app'));
    expect(order.events.slice(external)).toContain('mark');
  });

  it('adds nothing when the notification was already delivered (a duplicate job)', async () => {
    const database = db();
    database.auditLog.findUnique.mockResolvedValue({
      id: 'a1',
      action: SUSPICIOUS_ACTION,
      createdAt: NOW,
      details: {
        projectId: 'p1',
        kind: 'new-ref',
        scope: 'default',
        notify: true,
        delivered: true,
      },
    });
    expect(
      await deliverSuspicious(database as never, 'a1', { finalAttempt: false })
    ).toBe('already-delivered');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

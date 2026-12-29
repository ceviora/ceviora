/**
 * #386 CRO-1 / CRO-2 / LCC-2: the text that `deliverFindings` hands to the Slack / webhook outbox carries the advisory
 * attribution, and a long body is cut so that the attribution line still fits whole within the outbox limit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.hoisted(() => vi.fn());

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

import {
  ADVISORY_ATTRIBUTION,
  deliverFindings,
  describeFindings,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';
import { buildOutboxContent } from '@/app/lib/notifications/external-outbox';
import {
  BODY_MAX,
  FINDING_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const finding = (i: number, summary: string | null): FindingRow => ({
  id: `f${i}`,
  advisoryId: `GHSA-aaaa-bbbb-${String(i).padStart(4, '0')}`,
  ecosystem: 'npm',
  name: `pkg-${i}`,
  version: `1.0.${i}`,
  isMalicious: false,
  openedAt: NOW,
  summary,
});

beforeEach(() => {
  enqueue.mockReset();
  enqueue.mockImplementation(async () => ({ added: 0, existing: 0 }));
  vi.unstubAllEnvs();
});

describe('the external text', () => {
  it('ends with the attribution and fits the outbox limit even when the body is long', () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      finding(i, 'x'.repeat(200))
    );
    const m = describeFindings('vulnerable', 'web', rows, 'p1');
    expect(Array.from(m.external).length).toBeLessThanOrEqual(BODY_MAX);
    const content = buildOutboxContent({
      teamId: 't9',
      incidentKey: 'finding-p1-v-x',
      type: FINDING_NOTIFICATION_TYPE,
      severity: 'MEDIUM',
      title: m.title,
      text: m.external,
      path: m.path,
      data: { projectId: 'p1' },
    });
    expect(content.text.split('\n').at(-1)).toBe(ADVISORY_ATTRIBUTION);
  });

  it('is the in-app text when no summary is shown', () => {
    const m = describeFindings('vulnerable', 'web', [finding(1, null)], 'p1');
    expect(m.external).toBe(m.inApp);
  });

  it('is what deliverFindings hands to the outbox', async () => {
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'true');
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', '2026-01-01T00:00:00Z');
    const { EmailService } = await import('@/app/lib/services/email');
    vi.spyOn(EmailService, 'sendEmail').mockResolvedValue({
      success: true,
    } as never);
    const row = finding(1, 'Prototype pollution');
    const query = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('pg_try_advisory_xact_lock')) return [{ locked: true }];
      if (text.includes('FROM project_findings f')) return [row];
      if (text.includes('count(DISTINCT')) return [{ count: 0 }];
      return [];
    });
    const base = {
      $queryRaw: query,
      $executeRaw: vi.fn(async () => 1),
      supplyChainProject: {
        findFirst: vi.fn(async () => ({
          name: 'web',
          team: {
            id: 't9',
            members: [
              {
                user: {
                  id: 'u1',
                  email: 'o@example.test',
                  emailVerified: true,
                },
              },
            ],
          },
        })),
      },
      notificationSetting: { findMany: vi.fn(async () => []) },
      userNotification: {
        createMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => ({ id: 'n1', createdAt: NOW })),
        findUnique: vi.fn(async () => null),
      },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    const db = {
      ...base,
      $transaction: vi.fn(async (fn: (tx: typeof base) => unknown) => fn(base)),
    };
    await deliverFindings(db as never, 'p1', { finalAttempt: false, now: NOW });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, n] = enqueue.mock.calls[0]!;
    expect(n.text.endsWith(`\n${ADVISORY_ATTRIBUTION}`)).toBe(true);
  });
});

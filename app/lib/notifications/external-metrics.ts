/**
 * ADR-0031 section 4: Prometheus metrics of the external notification outbox. Labels come from fixed sets only (never a
 * URL, a row id or a setting id).
 *
 * `ceviora_external_notify_total` is a counter of the worker process, which is not scraped, so it does not reach
 * Prometheus. The worker's log carries the failures (retried, failed, expired, producer_failed, with codes only); a
 * delivery has no log line and is seen in the row itself (`status = DELIVERED`, `sentAt`). What
 * is scraped is the PENDING gauges, which `/api/metrics` reads from `notification_logs` at scrape time (see
 * `refreshExternalNotifyMetrics`). A metric of the registry is reused when this module is evaluated twice.
 */
import { Counter, Gauge } from 'prom-client';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';
import { OUTBOX_ID_PREFIX } from './external-notify-config';

/**
 * delivered; retry (a temporary failure that will be tried again); failed (permanent, or out of attempts); expired (a
 * row older than 24 hours, not sent); producer_failed (the rows of an incident could not be written).
 */
export const EXTERNAL_OUTCOMES = [
  'delivered',
  'retry',
  'failed',
  'expired',
  'producer_failed',
] as const;
export type ExternalMetricOutcome = (typeof EXTERNAL_OUTCOMES)[number];
export const EXTERNAL_CHANNELS = ['slack', 'webhook', 'other'] as const;
export type ExternalChannelLabel = (typeof EXTERNAL_CHANNELS)[number];

export const externalNotifyTotal = registeredMetric(
  'ceviora_external_notify_total',
  () =>
    new Counter({
      name: 'ceviora_external_notify_total',
      help: 'External (Slack, webhook) notifications by channel and outcome: delivered, retry (a temporary failure that will be tried again), failed (permanent or out of attempts), expired (older than 24 hours, not sent), producer_failed (the rows could not be written)',
      labelNames: ['channel', 'outcome'],
      registers: [metricsRegistry],
    })
);

export const externalNotifyPending = registeredMetric(
  'ceviora_external_notify_pending',
  () =>
    new Gauge({
      name: 'ceviora_external_notify_pending',
      help: 'Outbox rows of the external notification that are still PENDING',
      registers: [metricsRegistry],
    })
);

export const externalNotifyOldestPendingAge = registeredMetric(
  'ceviora_external_notify_oldest_pending_age_seconds',
  () =>
    new Gauge({
      name: 'ceviora_external_notify_oldest_pending_age_seconds',
      help: 'Age of the oldest PENDING outbox row of the external notification (0 when none waits)',
      registers: [metricsRegistry],
    })
);

export function recordExternalNotify(
  channel: string,
  outcome: ExternalMetricOutcome,
  count = 1
): void {
  if (count <= 0) return;
  const label: ExternalChannelLabel =
    channel === 'SLACK' ? 'slack' : channel === 'WEBHOOK' ? 'webhook' : 'other';
  externalNotifyTotal.inc({ channel: label, outcome }, count);
}

/** Read from `notification_logs` at scrape time and after each sweep; a failed read leaves the gauges as they were. */
export async function refreshExternalNotifyMetrics(
  db: Pick<PrismaClient, 'notificationLog'>,
  now: Date = new Date()
): Promise<void> {
  const result = await db.notificationLog.aggregate({
    where: { status: 'PENDING', id: { startsWith: OUTBOX_ID_PREFIX } },
    _count: { _all: true },
    _min: { createdAt: true },
  });
  externalNotifyPending.set(result._count._all);
  const oldest = result._min.createdAt;
  externalNotifyOldestPendingAge.set(
    oldest ? Math.max(0, (now.getTime() - oldest.getTime()) / 1000) : 0
  );
}

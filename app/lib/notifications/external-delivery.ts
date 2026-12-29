/**
 * ADR-0031 section 4 (PR-B): sending one outbox row of the external notification, and the sweep. Run by the
 * `external-notify` worker.
 *
 * The URL is read again from the setting the row points at and checked again (`checkSlackWebhookUrl` /
 * `checkOutboundUrl`, a webhook on Slack's host refused, the addresses checked with DNS by the channels' own pinned
 * fetch). The send goes through the existing channels only (`SlackChannel`, `WebhookChannel`): no new way to fetch.
 * Everything that can be decided before a send is `preflight` (pure); `deliverExternal` reads, sends and records.
 *
 * What becomes of a failure:
 * - temporary (429, 408, 5xx, no answer, a name that did not resolve): retried by the queue, 6 attempts in all with
 *   exponential back-off; the last one makes the row FAILED;
 * - permanent (any other 4xx, a refused address, a webhook on Slack's host, a setting that changed or was switched
 *   off): FAILED at once;
 * - a row older than 24 hours is FAILED (`EXPIRED`) whatever its state, and is not sent.
 * `errorMessage` holds a code only: the closed vocabulary of send-failure-codes.ts, or one of OUTBOX_FAILURE_CODES.
 * What the other side answered and why an address was refused are never stored. Delivery is at least once (a webhook
 * receiver can dedupe on `X-Ceviora-Delivery`, the row id).
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { SlackChannel } from '@/app/api/_lib/notifications/channels/slack';
import { WebhookChannel } from '@/app/api/_lib/notifications/channels/webhook';
import type { NotificationPayload } from '@/app/api/_lib/notifications/types';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import {
  DestinationError,
  chain,
  classifySendFailure,
} from '@/app/lib/notifications/send-failure';
import type { SendFailureCode } from '@/app/lib/notifications/send-failure-codes';
import {
  EXTERNAL_ATTEMPTS,
  EXTERNAL_EXPIRY_MS,
  EXTERNAL_SWEEP_BATCH,
  EXTERNAL_SWEEP_GRACE_MS,
  OUTBOX_ID_PREFIX,
  externalSweepMax,
} from './external-notify-config';
import {
  destinationOf,
  outboxContentSchema,
  outboxRowId,
  type OutboxContent,
} from './external-outbox';
import {
  recordExternalNotify,
  refreshExternalNotifyMetrics,
} from './external-metrics';
import {
  addExternalJobs,
  externalQueue,
  type ExternalQueue,
} from './external-queue';

/** Reasons of the outbox itself, besides the vocabulary of send-failure-codes.ts */
export const OUTBOX_FAILURE_CODES = [
  'EXPIRED',
  'DESTINATION_CHANGED',
  'INVALID_CONTENT',
] as const;
export type OutboxFailureCode = (typeof OUTBOX_FAILURE_CODES)[number];
/** Every code `errorMessage` of an outbox row can hold */
export type FailureCode = SendFailureCode | OutboxFailureCode;

type Db = Pick<PrismaClient, 'notificationLog'>;

export type DeliverResult =
  | { outcome: 'delivered' }
  | { outcome: 'retry'; code: FailureCode }
  | { outcome: 'failed'; code: FailureCode }
  | { outcome: 'skipped'; reason: 'missing' | 'not-pending' | 'not-outbox' };

export interface Failure {
  /** True when the queue should try again */
  retry: boolean;
  code: FailureCode;
}

const isSuccessStatus = (status: number) => status >= 200 && status < 300;

/** A name that did not resolve (the lookup failed, or answered nothing) is the network's, not a refusal of ours */
const isDnsFailure = (error: unknown): boolean =>
  chain(error).some(
    item =>
      item instanceof UnsafeOutboundUrlError && item.code === 'dns-failure'
  );

/**
 * Sorts a send error into retry or fail-now. `observedStatus` is the status of a response that `slackPinnedFetch` saw
 * (null: no answer; undefined: not observed, a webhook). When a non-2xx response was seen, that status decides; the
 * shape of the library's error is not read for it. A DNS failure is temporary; any other refusal of an address
 * (`blocked-address` and the like) is permanent.
 */
export function classifyExternalFailure(
  error: unknown,
  observedStatus?: number | null
): Failure {
  if (typeof observedStatus === 'number' && !isSuccessStatus(observedStatus))
    return fromSend(
      classifySendFailure(new DestinationError(observedStatus)).code
    );
  if (isDnsFailure(error))
    return { retry: true, code: 'DESTINATION_UNAVAILABLE' };
  return fromSend(classifySendFailure(error).code);
}

// 429, 408, 5xx and no answer map to these two; an error nobody recognises is tried again (bounded by the attempts)
const fromSend = (code: SendFailureCode): Failure => ({
  retry:
    code === 'DESTINATION_RATE_LIMITED' ||
    code === 'DESTINATION_UNAVAILABLE' ||
    code === 'UNKNOWN',
  code,
});

/** What a row and its setting say, as read by `deliverExternal` */
export interface PreflightRow {
  id: string;
  alertId: string | null;
  channel: string;
  content: string;
  createdAt: Date;
  setting: {
    isEnabled: boolean;
    settings: unknown;
    user: { deletedAt: Date | null };
  };
}

export type Preflight =
  | {
      ok: true;
      url: string;
      channel: 'SLACK' | 'WEBHOOK';
      content: OutboxContent;
    }
  | { ok: false; code: FailureCode };

/**
 * Everything that is decided before a send, without I/O: the row is not past 24 hours, its channel is one we send, its
 * setting is still on and its person still there, the URL of the setting passes the checks again and is the address the
 * row was made for, and the body is the strict version 1.
 */
export function preflight(row: PreflightRow, now: Date): Preflight {
  const no = (code: FailureCode): Preflight => ({ ok: false, code });
  if (now.getTime() - row.createdAt.getTime() > EXTERNAL_EXPIRY_MS)
    return no('EXPIRED');
  if (row.channel !== 'SLACK' && row.channel !== 'WEBHOOK')
    return no('CHANNEL_NOT_SUPPORTED');
  if (!row.setting.isEnabled || row.setting.user.deletedAt !== null)
    return no('CHANNEL_NOT_ENABLED');
  const url = destinationOf(row.channel, row.setting.settings);
  if (url === null) return no('DESTINATION_NOT_ALLOWED');
  if (outboxRowId(row.alertId ?? '', row.channel, url) !== row.id)
    return no('DESTINATION_CHANGED');
  let parsed;
  try {
    parsed = outboxContentSchema.safeParse(JSON.parse(row.content));
  } catch {
    return no('INVALID_CONTENT');
  }
  if (!parsed.success) return no('INVALID_CONTENT');
  return { ok: true, url, channel: row.channel, content: parsed.data };
}

/** Writes the end (or the last temporary failure) of a row that is still PENDING. False: it was not (anymore). */
async function record(
  db: Db,
  id: string,
  data:
    | { status: 'DELIVERED'; errorMessage: null; sentAt: Date }
    | { status: 'FAILED'; errorMessage: FailureCode }
    | { errorMessage: FailureCode }
): Promise<boolean> {
  const result = await db.notificationLog.updateMany({
    where: { id, status: 'PENDING' },
    data: { ...data, attempts: { increment: 1 } },
  });
  return result.count > 0;
}

export interface DeliverOptions {
  /** The attempt in progress, from 1 */
  attempt: number;
  maxAttempts?: number;
  now?: Date;
}

/** The message of a row that passed `preflight`: the words of its strict body, the row's own id and time */
function buildPayload(
  row: {
    id: string;
    subject: string | null;
    createdAt: Date;
    setting: { userId: string };
  },
  checked: Extract<Preflight, { ok: true }>
): NotificationPayload {
  const { url, content, channel } = checked;
  return {
    alertId: row.id,
    userId: row.setting.userId,
    channel,
    recipient: url,
    subject: row.subject ?? content.title,
    content: content.text,
    type: content.type,
    severity: content.severity,
    ...(content.path !== null && { path: content.path }),
    data: content.data,
    createdAt: row.createdAt,
  };
}

/** One send through the existing channel, and what a failure of it means */
async function send(
  channel: 'SLACK' | 'WEBHOOK',
  payload: NotificationPayload
): Promise<{ ok: true } | { ok: false; failure: Failure }> {
  const observed: { status: number | null } = { status: null };
  try {
    if (channel === 'SLACK') await new SlackChannel().send(payload, observed);
    else await new WebhookChannel().send(payload);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      failure: classifyExternalFailure(
        error,
        channel === 'SLACK' ? observed.status : undefined
      ),
    };
  }
}

const notPending: DeliverResult = { outcome: 'skipped', reason: 'not-pending' };

/** One attempt on one outbox row. Never throws for a send problem: the outcome says what to do. */
export async function deliverExternal(
  db: Db,
  logId: string,
  options: DeliverOptions
): Promise<DeliverResult> {
  const now = options.now ?? new Date();
  const maxAttempts = options.maxAttempts ?? EXTERNAL_ATTEMPTS;
  if (!logId.startsWith(OUTBOX_ID_PREFIX))
    return { outcome: 'skipped', reason: 'not-outbox' };
  const row = await db.notificationLog.findUnique({
    where: { id: logId },
    select: {
      id: true,
      alertId: true,
      channel: true,
      subject: true,
      content: true,
      status: true,
      createdAt: true,
      setting: {
        select: {
          userId: true,
          isEnabled: true,
          settings: true,
          user: { select: { deletedAt: true } },
        },
      },
    },
  });
  if (!row) {
    // The setting of the row was deleted (its person, or a reset): the cascade took the row with it
    logger.warn('External notification row is gone; nothing to send', {
      metadata: { logId },
    });
    recordExternalNotify('other', 'failed');
    return { outcome: 'skipped', reason: 'missing' };
  }
  if (row.status !== 'PENDING') return notPending;

  const fail = async (code: FailureCode): Promise<DeliverResult> => {
    if (!(await record(db, row.id, { status: 'FAILED', errorMessage: code })))
      return notPending;
    recordExternalNotify(
      row.channel,
      code === 'EXPIRED' ? 'expired' : 'failed'
    );
    logger.warn('External notification failed', {
      metadata: { channel: row.channel, code, attempt: options.attempt },
    });
    return { outcome: 'failed', code };
  };

  const checked = preflight(row, now);
  // `in` で絞る（strict でない tsconfig でも boolean の判別が効くように）
  if ('code' in checked) return fail(checked.code);
  const { channel } = checked;

  const payload = buildPayload(row, checked);
  const sent = await send(channel, payload);
  if ('failure' in sent) {
    const { failure } = sent;
    if (!failure.retry || options.attempt >= maxAttempts)
      return fail(failure.code);
    if (!(await record(db, row.id, { errorMessage: failure.code })))
      return notPending;
    recordExternalNotify(channel, 'retry');
    logger.warn('External notification failed temporarily; it is retried', {
      metadata: { channel, code: failure.code, attempt: options.attempt },
    });
    return { outcome: 'retry', code: failure.code };
  }
  if (
    !(await record(db, row.id, {
      status: 'DELIVERED',
      errorMessage: null,
      sentAt: now,
    }))
  )
    return notPending;
  recordExternalNotify(channel, 'delivered');
  return { outcome: 'delivered' };
}

export interface SweepResult {
  expired: number;
  queued: number;
}

/**
 * Fails the PENDING rows older than 24 hours, and queues a job for every PENDING row that has waited longer than the
 * grace (its job was never added, was lost, or failed and was removed), page by page (keyset on createdAt, id), up to
 * EXTERNAL_NOTIFY_SWEEP_MAX. A job that already exists for a row is the same job (the row id is the job id), so adding
 * it again does nothing. Then refreshes the gauges.
 */
export async function sweepExternal(
  db: Db,
  queue: ExternalQueue = externalQueue,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env
): Promise<SweepResult> {
  const expired = await db.notificationLog.updateMany({
    where: {
      id: { startsWith: OUTBOX_ID_PREFIX },
      status: 'PENDING',
      createdAt: { lt: new Date(now.getTime() - EXTERNAL_EXPIRY_MS) },
    },
    data: {
      status: 'FAILED',
      errorMessage: 'EXPIRED' satisfies FailureCode,
      // counted like the rows `deliverExternal` closes
      attempts: { increment: 1 },
    },
  });
  recordExternalNotify('other', 'expired', expired.count);
  if (expired.count > 0)
    logger.error('External notifications expired undelivered', {
      metadata: { rows: expired.count },
    });

  const cutoff = new Date(now.getTime() - EXTERNAL_SWEEP_GRACE_MS);
  const max = externalSweepMax(env);
  let queued = 0;
  let after: { createdAt: Date; id: string } | null = null;
  while (queued < max) {
    const limit = Math.min(EXTERNAL_SWEEP_BATCH, max - queued);
    const page: Array<{ id: string; createdAt: Date }> =
      await db.notificationLog.findMany({
        where: {
          id: { startsWith: OUTBOX_ID_PREFIX },
          status: 'PENDING',
          createdAt: { lt: cutoff },
          ...(after && {
            OR: [
              { createdAt: { gt: after.createdAt } },
              { createdAt: after.createdAt, id: { gt: after.id } },
            ],
          }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true, createdAt: true },
      });
    if (page.length === 0) break;
    try {
      const added = await addExternalJobs(
        page.map(r => r.id),
        queue,
        undefined,
        { force: true }
      );
      // force の add は今は false を返さない（契約が変わったときの守り）/ never false with force today: a guard
      if (!added) break;
    } catch (error) {
      logger.warn('Sweep could not queue external notifications', {
        metadata: { error: (error as Error).message.slice(0, 200) },
      });
      break;
    }
    queued += page.length;
    const last = page[page.length - 1]!;
    after = { createdAt: last.createdAt, id: last.id };
    if (page.length < limit) break;
  }
  await refreshExternalNotifyMetrics(db, now).catch(() => undefined);
  return { expired: expired.count, queued };
}

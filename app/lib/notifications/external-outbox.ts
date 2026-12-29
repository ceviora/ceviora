/**
 * ADR-0031 section 4 (PR-B): the producer of the external notification outbox.
 *
 * `notification_logs` is the outbox. A delivery path (vendor notice, finding, suspicious submission) calls
 * `enqueueExternalNotifications` after its required sends and before its completion mark; this adds one PENDING row
 * per distinct destination and a job for each new row, and never waits for the queue to deliver anything.
 *
 * - Recipients: the saved, enabled Slack and webhook settings of the active OWNER / ADMIN of the team (a member's
 *   setting is not read). The setting must hold a URL that passes the same checks as a save and as a send.
 * - The id of a row is `ext-` + sha256 of (the incident key, the channel, the normalised URL): two admins who saved the
 *   same URL are one row, and running a path again adds nothing (`skipDuplicates`). The row's `settingId` is the first
 *   such setting by id (deterministic), and the URL is read again from that setting when the row is sent.
 * - The row holds the masked recipient, the subject and a strict version-1 body (`outboxContentSchema`). The URL is in
 *   neither the row nor the job.
 * - Off (the default) it does nothing and asks the database nothing. It never throws: the required sends already
 *   happened, and a failure here must not hold up the completion mark of the path (it is logged and counted).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  NotificationChannel,
  PrismaClient,
} from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  UnsafeOutboundUrlError,
  checkOutboundUrl,
  checkSlackWebhookUrl,
} from '@/lib/security/outbound-url';
import { isObject } from '@/app/lib/type-utils';
import {
  loggedRecipient,
  urlKeyOf,
} from '@/app/lib/notifications/preference-redact';
import { isSlackWebhookHostUrl } from '@/app/lib/notifications/send-failure';
import { safeNotificationLink } from '@/app/lib/notifications/link';
import {
  BODY_MAX,
  TITLE_MAX,
  truncateToColumn,
  FINDING_NOTIFICATION_TYPE,
  SUSPICIOUS_NOTIFICATION_TYPE,
  VENDOR_INCIDENT_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';
import {
  OUTBOX_ID_PREFIX,
  externalNotifyEnabled,
} from './external-notify-config';
import { addExternalJobs, type ExternalQueue } from './external-queue';
import { recordExternalNotify } from './external-metrics';

export const EXTERNAL_CHANNELS_LIST = ['SLACK', 'WEBHOOK'] as const;
type ExternalChannel = (typeof EXTERNAL_CHANNELS_LIST)[number];

/** The strict version-1 body kept in `notification_logs.content`: the in-app words and ids, nothing else. */
export const outboxContentSchema = z.strictObject({
  v: z.literal(1),
  type: z.enum([
    SUSPICIOUS_NOTIFICATION_TYPE,
    VENDOR_INCIDENT_NOTIFICATION_TYPE,
    FINDING_NOTIFICATION_TYPE,
  ]),
  severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']),
  title: z.string().max(TITLE_MAX),
  text: z.string().max(BODY_MAX),
  path: z.string().max(512).nullable(),
  data: z
    .record(z.string().max(32), z.string().max(64))
    .refine(d => Object.keys(d).length <= 4, 'too many keys'),
});
export type OutboxContent = z.infer<typeof outboxContentSchema>;

export interface ExternalNotification {
  teamId: string;
  /** The id of the source event (a notice id, an audit id, a finding set). Never built from external input. */
  incidentKey: string;
  type: OutboxContent['type'];
  severity: OutboxContent['severity'];
  /** The in-app title and body of the notification */
  title: string;
  text: string;
  path?: string | null;
  /** Ids only */
  data: Record<string, string>;
}

/**
 * The URL in its one form: https only, lower-case host without a trailing dot, no default port, no fragment. The
 * checks that make an address safe are not here (`checkOutboundUrl` runs on the result); this makes two spellings of
 * one address one row.
 */
export function normalizeDestinationUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  let host = url.hostname.toLowerCase();
  while (host.endsWith('.')) host = host.slice(0, -1);
  url.hostname = host;
  return url.href;
}

export function outboxRowId(
  incidentKey: string,
  channel: string,
  normalizedUrl: string
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([incidentKey, channel, normalizedUrl]))
    .digest('hex');
  return `${OUTBOX_ID_PREFIX}${digest}`;
}

/**
 * The URL of a setting if it may be sent to, or null. The same checks as a send: Slack only hooks.slack.com/services/,
 * a webhook any public https address except Slack's host. (The addresses behind the name are checked again, with DNS,
 * when the row is sent.)
 */
export function destinationOf(
  channel: string,
  settings: unknown
): string | null {
  const key = urlKeyOf(channel);
  if (key === null || !isObject(settings)) return null;
  const raw = settings[key];
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    // `urlKeyOf` is only set for these two channels
    if (channel === 'SLACK') checkSlackWebhookUrl(raw);
    else {
      checkOutboundUrl(raw);
      if (isSlackWebhookHostUrl(raw)) return null;
    }
    return normalizeDestinationUrl(raw);
  } catch (error) {
    if (error instanceof UnsafeOutboundUrlError || error instanceof TypeError)
      return null;
    throw error;
  }
}

interface Candidate {
  id: string;
  settingId: string;
  channel: ExternalChannel;
  recipient: string;
}

/** The rows to add for a notification, one per distinct (channel, URL), from the settings in id order. */
export function planRows(
  incidentKey: string,
  settings: ReadonlyArray<{ id: string; channel: string; settings: unknown }>
): Candidate[] {
  const byId = new Map<string, Candidate>();
  for (const setting of [...settings].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  )) {
    if (setting.channel !== 'SLACK' && setting.channel !== 'WEBHOOK') continue;
    const url = destinationOf(setting.channel, setting.settings);
    if (url === null) continue;
    const id = outboxRowId(incidentKey, setting.channel, url);
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      settingId: setting.id,
      channel: setting.channel,
      recipient: loggedRecipient(setting.channel, url),
    });
  }
  return [...byId.values()];
}

export function buildOutboxContent(n: ExternalNotification): OutboxContent {
  return outboxContentSchema.parse({
    v: 1,
    type: n.type,
    severity: n.severity,
    title: truncateToColumn(n.title, TITLE_MAX),
    text: truncateToColumn(n.text, BODY_MAX),
    path: n.path == null ? null : safeNotificationLink(n.path),
    data: n.data,
  });
}

export interface EnqueueResult {
  /** Rows that did not exist before */
  added: number;
  /** Rows that already existed (a second run) */
  existing: number;
}

type Db = Pick<PrismaClient, 'notificationSetting' | 'notificationLog'>;

/**
 * Adds the outbox rows of one notification and hands them to the queue. Never throws. Does nothing (and reads nothing)
 * while `EXTERNAL_NOTIFY_ENABLED` is not `true`.
 */
export async function enqueueExternalNotifications(
  db: Db,
  notification: ExternalNotification,
  options: { queue?: ExternalQueue; env?: NodeJS.ProcessEnv } = {}
): Promise<EnqueueResult> {
  const none: EnqueueResult = { added: 0, existing: 0 };
  if (!externalNotifyEnabled(options.env)) return none;
  try {
    const settings = await db.notificationSetting.findMany({
      where: {
        channel: { in: [...EXTERNAL_CHANNELS_LIST] as NotificationChannel[] },
        isEnabled: true,
        user: {
          deletedAt: null,
          teamMembers: {
            some: {
              teamId: notification.teamId,
              role: { in: ['OWNER', 'ADMIN'] },
              leftAt: null,
            },
          },
        },
      },
      select: { id: true, channel: true, settings: true },
      orderBy: { id: 'asc' },
    });
    const rows = planRows(notification.incidentKey, settings);
    if (rows.length === 0) return none;

    const existing = await db.notificationLog.findMany({
      where: { id: { in: rows.map(r => r.id) } },
      select: { id: true },
    });
    const known = new Set(existing.map(r => r.id));
    const fresh = rows.filter(r => !known.has(r.id));
    if (fresh.length > 0) {
      const content = JSON.stringify(buildOutboxContent(notification));
      await db.notificationLog.createMany({
        data: fresh.map(r => ({
          id: r.id,
          settingId: r.settingId,
          alertId: notification.incidentKey,
          channel: r.channel,
          recipient: r.recipient,
          subject: truncateToColumn(notification.title, TITLE_MAX),
          content,
          status: 'PENDING' as const,
          attempts: 0,
        })),
        skipDuplicates: true,
      });
      try {
        await addExternalJobs(
          fresh.map(r => r.id),
          options.queue
        );
      } catch (error) {
        // The rows are the source of truth: the worker's sweep adds the jobs
        logger.warn(
          'External notification jobs could not be queued; the sweep will',
          {
            metadata: {
              rows: fresh.length,
              error: (error as Error).message.slice(0, 200),
            },
          }
        );
      }
    }
    return { added: fresh.length, existing: rows.length - fresh.length };
  } catch (error) {
    recordExternalNotify('other', 'producer_failed');
    logger.error(
      'External notification rows could not be added',
      {
        metadata: {
          type: notification.type,
          incidentKey: notification.incidentKey,
          teamId: notification.teamId,
        },
      },
      error as Error
    );
    return none;
  }
}

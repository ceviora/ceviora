/**
 * The one-time cleanup of credentials that older versions stored in the clear: (a) a Slack / webhook destination URL in
 * `notification_logs.recipient` (the log now stores `loggedRecipient`, the masked form), (b) the headers of a saved
 * webhook in `notification_settings.settings` (an `Authorization` value, for one; they are no longer kept).
 * Idempotent: `maskDestination` of a masked value is the same value, and an emptied `headers` is not touched again.
 * (c) the invitee's email in the `details` of the invitation events of `audit_logs` (the events no longer write it).
 * Dry-run counts only (the rows that would change). Used by scripts/notification-credentials-cleanup.ts.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { loggedRecipient } from '@/app/lib/notifications/preference-redact';

type Db = Pick<PrismaClient, 'notificationLog' | '$queryRaw' | '$executeRaw'>;

export const CLEANUP_BATCH = 500;
const MASKED_CHANNELS = ['SLACK', 'WEBHOOK'] as const;
/** The audit actions that used to carry the invitee's email in `details.email` */
const INVITATION_ACTIONS = [
  'INVITATION_SENT',
  'INVITATION_DECLINED',
  'INVITATION_CANCELLED',
] as const;

export interface CleanupResult {
  /** notification_logs rows whose recipient is (or would be) masked */
  recipients: number;
  /** notification_settings rows whose headers are (or would be) emptied */
  headers: number;
  /** audit_logs rows of an invitation event whose details.email is (or would be) removed */
  auditEmails: number;
}

/**
 * Pages by `id > cursor` (not an offset, and not a cursor on a row that may be gone: a row deleted between two pages
 * must not end the walk). An update is conditional on the recipient it read (a row changed or deleted meanwhile is
 * left, and counts 0 in the write).
 */
export async function cleanupLoggedRecipients(
  db: Pick<Db, 'notificationLog'>,
  apply: boolean,
  batchSize: number = CLEANUP_BATCH
): Promise<number> {
  let changed = 0;
  let cursor: string | undefined;
  for (;;) {
    const rows = await db.notificationLog.findMany({
      where: {
        channel: { in: [...MASKED_CHANNELS] },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, channel: true, recipient: true },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    if (rows.length === 0) return changed;
    for (const row of rows) {
      const masked = loggedRecipient(row.channel, row.recipient);
      if (masked === row.recipient) continue;
      if (!apply) {
        changed++;
        continue;
      }
      const { count } = await db.notificationLog.updateMany({
        where: { id: row.id, recipient: row.recipient },
        data: { recipient: masked },
      });
      changed += count;
    }
    cursor = rows[rows.length - 1]!.id;
  }
}

export async function cleanupWebhookHeaders(
  db: Pick<Db, '$queryRaw' | '$executeRaw'>,
  apply: boolean
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM notification_settings
      WHERE channel = 'WEBHOOK' AND jsonb_exists(settings, 'headers') AND settings -> 'headers' <> '{}'::jsonb`;
    return Number(rows[0]?.n ?? 0);
  }
  return db.$executeRaw`
    UPDATE notification_settings SET settings = jsonb_set(settings, '{headers}', '{}'::jsonb)
    WHERE channel = 'WEBHOOK' AND jsonb_exists(settings, 'headers') AND settings -> 'headers' <> '{}'::jsonb`;
}

/** The invitation events of the audit log that still carry the invitee's email: the key is removed (nothing else). */
export async function cleanupAuditEmails(
  db: Pick<Db, '$queryRaw' | '$executeRaw'>,
  apply: boolean
): Promise<number> {
  if (!apply) {
    const rows = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM audit_logs
      WHERE action IN (${Prisma.join([...INVITATION_ACTIONS])}) AND jsonb_typeof(details) = 'object' AND jsonb_exists(details, 'email')`;
    return Number(rows[0]?.n ?? 0);
  }
  return db.$executeRaw`
    UPDATE audit_logs SET details = details - 'email'
    WHERE action IN (${Prisma.join([...INVITATION_ACTIONS])}) AND jsonb_typeof(details) = 'object' AND jsonb_exists(details, 'email')`;
}

/**
 * All three. With `apply`, what is left is counted the way a dry-run counts it, and anything left is an error (a
 * cleanup that reports success while a credential remains is worse than one that fails).
 */
export async function cleanupNotificationCredentials(
  db: Db,
  apply: boolean,
  options: { batchSize?: number } = {}
): Promise<CleanupResult> {
  const result = {
    recipients: await cleanupLoggedRecipients(db, apply, options.batchSize),
    headers: await cleanupWebhookHeaders(db, apply),
    auditEmails: await cleanupAuditEmails(db, apply),
  };
  if (apply) {
    const left = await cleanupNotificationCredentials(db, false, options);
    if (left.recipients + left.headers + left.auditEmails > 0)
      throw new CleanupIncompleteError();
  }
  return result;
}

export class CleanupIncompleteError extends Error {
  constructor() {
    super('Rows that should have been cleaned are left');
    this.name = 'CleanupIncompleteError';
  }
}

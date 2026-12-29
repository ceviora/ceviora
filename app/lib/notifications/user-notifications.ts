/**
 * PTL-8' stage 2: the one place that writes `user_notifications` (the table's comment says so). The worker of every
 * source calls `saveUserNotification`; nothing else inserts a row.
 *
 * What it guarantees, whoever the caller is:
 * - title and body are cut to the column's length by code points (never in the middle of a surrogate pair) with `…`,
 *   and have no NUL (PostgreSQL rejects it in text);
 * - link is an in-app path (link.ts) or null, and a rejected link is logged;
 * - metadata is validated by the schema of its type, and a type without a schema cannot be stored;
 * - the dedupeKey is a source event id: a retried job stores no second copy (`createMany skipDuplicates`).
 */
import { z } from 'zod';
import type {
  Prisma,
  PrismaClient,
  Severity,
} from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { safeNotificationLink } from './link';

export const TITLE_MAX = 300;
export const BODY_MAX = 2000;
export const TYPE_MAX = 64;
export const DEDUPE_KEY_MAX = 255;

export const SUSPICIOUS_NOTIFICATION_TYPE =
  'supply_chain.submission.suspicious';
/** ADR-0024 pillar 2: a breach of a SaaS vendor the team uses. */
export const VENDOR_INCIDENT_NOTIFICATION_TYPE = 'vendor.incident.detected';
import { FINDING_NOTIFICATION_TYPE } from './finding-notification-type';
export { FINDING_NOTIFICATION_TYPE };

/**
 * The registry of notification types. A type that is not in it cannot be stored (see `saveUserNotification`) and its
 * rows are never listed or counted (user-notification-queries.ts builds its access rule from this table), so a new
 * type is invisible until someone decides who may read it:
 * - `schema`: what the type may keep in `metadata`: nothing but the ids that let the reader (and the access rule) find
 *   the source. Strict, so a new key cannot slip in unnoticed. The API never returns metadata.
 * - `access` (required): `self` = the user the row belongs to; `project-manager` = the user, and only while an active
 *   OWNER / ADMIN of the team that owns `metadata.projectId` (SEC-6); `team-member` = the user, and only while an
 *   active member (any role) of the active team `metadata.teamId`.
 */
export type NotificationAccess = 'self' | 'project-manager' | 'team-member';

export interface NotificationTypeDefinition {
  schema: z.ZodType;
  access: NotificationAccess;
}

export const notificationTypes = {
  [SUSPICIOUS_NOTIFICATION_TYPE]: {
    schema: z.strictObject({
      projectId: z.string().min(1).max(64),
      auditId: z.string().min(1).max(64),
    }),
    access: 'project-manager',
  },
  [VENDOR_INCIDENT_NOTIFICATION_TYPE]: {
    schema: z.strictObject({
      teamId: z.string().min(1).max(64),
      incidentId: z.string().min(1).max(64),
    }),
    access: 'team-member',
  },
  // The recipients are the OWNER / ADMIN of the team (the same people as the suspicious submission), so the same
  // access rule applies: a MEMBER / VIEWER or someone who left does not see it
  [FINDING_NOTIFICATION_TYPE]: {
    schema: z.strictObject({
      projectId: z.string().min(1).max(64),
      findingIds: z.array(z.string().min(1).max(64)).max(20).optional(),
    }),
    access: 'project-manager',
  },
} as const satisfies Record<string, NotificationTypeDefinition>;

export type UserNotificationType = keyof typeof notificationTypes;

export function isKnownNotificationType(
  type: string
): type is UserNotificationType {
  return Object.hasOwn(notificationTypes, type);
}

/** At most `max` code points; a longer text ends with `…` (so it is still `max` in all). NUL is dropped. */
export function truncateToColumn(text: string, max: number): string {
  const chars = Array.from(text.replace(/\u0000/g, ''));
  return chars.length > max
    ? `${chars.slice(0, max - 1).join('')}…`
    : chars.join('');
}

export interface UserNotificationInput {
  type: UserNotificationType;
  severity: Severity;
  title: string;
  body: string;
  link?: string | null;
  metadata: unknown;
  /** The id of the source event (an audit row id). Never built from external input. */
  dedupeKey: string;
}

export interface SavedUserNotification {
  id: string;
  /** False when the row already existed (a retry). */
  created: boolean;
}

/**
 * Saves one notification for one user. Throws when the save fails (the caller retries) or when the input is wrong
 * (a type without a schema, metadata that does not fit it, a dedupeKey that is empty or too long).
 */
export async function saveUserNotification(
  db: PrismaClient,
  userId: string,
  input: UserNotificationInput
): Promise<SavedUserNotification> {
  if (!isKnownNotificationType(input.type))
    throw new Error('user notification type is not registered');
  const metadata = notificationTypes[input.type].schema.parse(
    input.metadata
  ) as Prisma.InputJsonValue;
  if (input.dedupeKey.length === 0 || input.dedupeKey.length > DEDUPE_KEY_MAX)
    throw new Error('user notification dedupeKey is empty or too long');

  let link: string | null = null;
  if (input.link != null) {
    link = safeNotificationLink(input.link);
    if (link === null)
      logger.warn('User notification link rejected; stored without a link', {
        metadata: { type: input.type, dedupeKey: input.dedupeKey, userId },
      });
  }

  const created = await db.userNotification.createMany({
    data: [
      {
        userId,
        type: input.type,
        severity: input.severity,
        title: truncateToColumn(input.title, TITLE_MAX),
        body: truncateToColumn(input.body, BODY_MAX),
        link,
        metadata,
        dedupeKey: input.dedupeKey,
      },
    ],
    skipDuplicates: true,
  });
  // createMany returns no ids: the row is read back by its key (it exists either way, a retry found it there)
  const row = await db.userNotification.findUniqueOrThrow({
    where: {
      userId_type_dedupeKey: {
        userId,
        type: input.type,
        dedupeKey: input.dedupeKey,
      },
    },
    select: { id: true },
  });
  return { id: row.id, created: created.count > 0 };
}

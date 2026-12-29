/**
 * PTL-8' stage 2: what the notification API reads and updates. Every query starts from the session's userId; none takes
 * a user id from the request.
 *
 * Who may read a notification (SEC-6, fail-closed). The rule is built from the registry in user-notifications.ts, one
 * clause per registered type, and a row of a type that is not registered matches nothing: it is neither listed nor
 * counted nor marked. A `project-manager` type (a security finding of a team's project) is visible only while the user
 * is an active OWNER / ADMIN (not MEMBER / VIEWER, not left) of the team that owns `metadata.projectId`, and the
 * project and the team are neither deleted nor inactive. Deleting rows when someone leaves would miss the demotion, a
 * deleted team and every code path that ends a membership (there are several), so the rule is applied when reading:
 * the rows stay (the retention job removes them) and are visible again if the person comes back.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { z } from 'zod';
import { safeNotificationLink } from './link';
import { notificationTypes } from './user-notifications';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

/** The keys of a notification in an API response. Metadata is deliberately not one of them. */
export const NOTIFICATION_RESPONSE_KEYS = [
  'id',
  'type',
  'severity',
  'title',
  'body',
  'link',
  'createdAt',
  'readAt',
] as const;

export interface NotificationItem {
  id: string;
  type: string;
  severity: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationPage {
  items: NotificationItem[];
  nextCursor: string | null;
}

/** `n` is the alias of user_notifications in the statements below. */
const projectManagerRule = Prisma.sql`EXISTS (
    SELECT 1
    FROM supply_chain_projects p
    JOIN teams t ON t.id = p."teamId"
    JOIN team_members m ON m."teamId" = p."teamId"
    WHERE p.id = n.metadata->>'projectId' AND p."deletedAt" IS NULL
      AND t."deletedAt" IS NULL AND t."isActive"
      AND m."userId" = n."userId" AND m."leftAt" IS NULL AND m.role IN ('OWNER', 'ADMIN'))`;

/** `team-member`: the user is still a member (any role) of the active team named in the metadata. */
const teamMemberRule = Prisma.sql`EXISTS (
    SELECT 1
    FROM teams t
    JOIN team_members m ON m."teamId" = t.id
    WHERE t.id = n.metadata->>'teamId' AND t."deletedAt" IS NULL AND t."isActive"
      AND m."userId" = n."userId" AND m."leftAt" IS NULL)`;

export function buildVisibleRule(
  registry: Record<string, { access: 'self' | 'project-manager' | 'team-member' }>
): Prisma.Sql {
  const clauses = Object.entries(registry).map(([type, { access }]) =>
    access === 'self'
      ? Prisma.sql`n.type = ${type}`
      : access === 'team-member'
        ? Prisma.sql`(n.type = ${type} AND ${teamMemberRule})`
        : Prisma.sql`(n.type = ${type} AND ${projectManagerRule})`
  );
  // No registered type: nothing is visible
  return clauses.length === 0
    ? Prisma.sql`FALSE`
    : Prisma.sql`(${Prisma.join(clauses, ' OR ')})`;
}

const visible = buildVisibleRule(notificationTypes);

const cursorSchema = z.tuple([z.iso.datetime(), z.string().min(1).max(64)]);

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString(
    'base64url'
  );
}

/** The (createdAt, id) of a cursor, or null when it is not one this API issued. */
export function decodeCursor(
  cursor: string
): { createdAt: Date; id: string } | null {
  if (cursor.length > 200) return null;
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    );
    return parsed.success
      ? { createdAt: new Date(parsed.data[0]), id: parsed.data[1] }
      : null;
  } catch {
    return null;
  }
}

interface Row {
  id: string;
  type: string;
  severity: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: Date;
  readAt: Date | null;
}

/**
 * One page, newest first, ordered by (createdAt, id) so that rows with the same createdAt are neither repeated nor
 * skipped across pages. `limit + 1` rows are read to know whether there is a next page. The link is checked once more
 * here (it was checked when stored): a row that was written some other way still cannot hand out a bad link.
 */
export async function listNotifications(
  db: PrismaClient,
  userId: string,
  opts: {
    limit: number;
    unreadOnly: boolean;
    after: { createdAt: Date; id: string } | null;
  }
): Promise<NotificationPage> {
  const limit = Math.min(Math.max(1, opts.limit), MAX_PAGE_SIZE);
  const unread = opts.unreadOnly
    ? Prisma.sql`AND n."readAt" IS NULL`
    : Prisma.empty;
  const after = opts.after
    ? Prisma.sql`AND n."createdAt" <= ${opts.after.createdAt} AND (n."createdAt" < ${opts.after.createdAt} OR (n."createdAt" = ${opts.after.createdAt} AND n.id < ${opts.after.id}))`
    : Prisma.empty;
  const rows = await db.$queryRaw<Row[]>`
    SELECT n.id, n.type, n.severity::text AS severity, n.title, n.body, n.link, n."createdAt", n."readAt"
    FROM user_notifications n
    WHERE n."userId" = ${userId} ${unread} ${after} AND ${visible}
    ORDER BY n."createdAt" DESC, n.id DESC
    LIMIT ${limit + 1}`;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(r => ({
      id: r.id,
      type: r.type,
      severity: r.severity,
      title: r.title,
      body: r.body,
      link: safeNotificationLink(r.link),
      createdAt: r.createdAt.toISOString(),
      readAt: r.readAt ? r.readAt.toISOString() : null,
    })),
    nextCursor:
      rows.length > limit && last
        ? encodeCursor(last.createdAt, last.id)
        : null,
  };
}

export async function countUnread(
  db: PrismaClient,
  userId: string
): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM user_notifications n
    WHERE n."userId" = ${userId} AND n."readAt" IS NULL AND ${visible}`;
  return row?.count ?? 0;
}

/**
 * Marks one notification of the user read. `missing`: no such visible row of this user (someone else's id, an unknown
 * id and a row the user may no longer see look the same). `already`: it was read before (readAt is not touched again).
 */
export async function markRead(
  db: PrismaClient,
  userId: string,
  id: string,
  now: Date = new Date()
): Promise<'updated' | 'already' | 'missing'> {
  const updated = await db.$executeRaw`
    UPDATE user_notifications n SET "readAt" = ${now}
    WHERE n.id = ${id} AND n."userId" = ${userId} AND n."readAt" IS NULL AND ${visible}`;
  if (updated > 0) return 'updated';
  const [row] = await db.$queryRaw<Array<{ one: number }>>`
    SELECT 1 AS one FROM user_notifications n
    WHERE n.id = ${id} AND n."userId" = ${userId} AND ${visible}`;
  return row ? 'already' : 'missing';
}

/**
 * Marks the user's unread notifications read, up to `before` (the newest `createdAt` the screen showed): one that
 * arrived after the screen was drawn stays unread, the person has not seen it.
 */
export async function markAllRead(
  db: PrismaClient,
  userId: string,
  before: Date,
  now: Date = new Date()
): Promise<number> {
  return db.$executeRaw`
    UPDATE user_notifications n SET "readAt" = ${now}
    WHERE n."userId" = ${userId} AND n."readAt" IS NULL AND n."createdAt" <= ${before} AND ${visible}`;
}

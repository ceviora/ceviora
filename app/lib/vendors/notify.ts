/**
 * ADR-0024 pillar 2: telling the teams that use a vendor about its incident.
 *
 * Two steps, both safe to repeat (the scheduled job runs them every time, and a crashed run is finished by the next):
 * 1. `createPendingNotices`: a `team_incident_notices` row for each (active team, vendor it still uses, recent incident),
 *    unique on (teamId, incidentId). A team whose `team_vendors` row has `deletedAt` set gets none.
 * 2. `deliverPendingNotices`: for each notice with no `notifiedAt`, send what has not been sent yet and set `notifiedAt`
 *    when every wanted target was reached.
 *
 * Channels: `confirmed` goes to e-mail (the team's active OWNER / ADMIN whose e-mail is verified) and to the in-app
 * notification of every active member; `suspected` goes in-app only.
 *
 * Delivery record (PTL-5): the `deliveredTargets` array (`<userId>:<channel>`) of an `audit_logs` row, as the suspicious-
 * submission delivery does it. No schema change; one row per notice with the deterministic id `vin-<noticeId>`, so
 * creating it cannot race into two rows. A target is recorded right after it is sent: a run that dies in between sends
 * that one target again (at-least-once); the in-app row cannot be duplicated either way (its dedupeKey is the notice id).
 *
 * suspected, then confirmed (PTL-7): they are two incidents (different source keys), and a team gets both. The
 * confirmed one is never held back or merged away: an e-mail that does not go out because an earlier suspicion exists
 * is the failure that matters here. Grouping them on screen is for the page (V-B), which can read both rows.
 *
 * Old incidents are stored but not announced: only an incident published within NOTICE_MAX_AGE_MS (and not in the
 * future) is, so the first read of a long feed does not tell a team about breaches from years ago, and an item with no
 * usable date (stored as UNDATED) is never announced. A notice that is still undelivered when its incident passes that
 * age is given up on, and that is logged once as an error (the metric and the alert are tracked).
 *
 * A notification that was delivered stays visible after the team drops the vendor (`team_vendors.deletedAt`): it is
 * history of something that was sent while the vendor was in use. It stops being visible when the user leaves the team
 * or the team is deleted or deactivated (the `team-member` access rule).
 */
import { z } from 'zod';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { mailableUserIds } from '@/app/lib/notifications/delivery-preferences';
import { EmailService } from '@/app/lib/services/email';
import {
  saveUserNotification,
  VENDOR_INCIDENT_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';
import { textToMailHtml } from '@/app/lib/text/html-escape';
import { errorCode } from '@/app/lib/monitoring/error-code';
import { emitToUserAnyProcess } from '@/app/lib/supply-chain/in-app-emitter';
import { cleanText, httpsUrlOnDomains, httpsUrlOrNull } from './sanitize';
import {
  parseDomains,
  parseRevokePlaybook,
  type PlaybookStep,
} from './schemas';
import { mailLink } from '@/app/lib/notifications/mail-link';
import { enqueueExternalNotifications } from '@/app/lib/notifications/external-outbox';

export const VENDOR_NOTICE_ACTION = 'vendor.incident.notice';
export const VENDOR_NOTICE_RESOURCE = 'team_incident_notice';
export const NOTICE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const NOTICE_BATCH = 200;

/** True when a notice is created for an incident published at `publishedAt`: the same bound as the notice job. */
export function isNoticeable(
  publishedAt: Date,
  now: Date = new Date()
): boolean {
  return (
    publishedAt.getTime() >= now.getTime() - NOTICE_MAX_AGE_MS &&
    publishedAt.getTime() <= now.getTime()
  );
}

type Channel = 'email' | 'in_app';
export type Mailer = (message: {
  to: string;
  subject: string;
  html: string;
  text: string;
}) => Promise<{
  success: boolean;
  error?: string;
}>;
export type Signal = (
  userId: string,
  event: string,
  data: unknown
) => Promise<void>;

export interface NotifyDeps {
  now?: Date;
  sendEmail?: Mailer;
  signal?: Signal;
}

const auditIdOf = (noticeId: string) => `vin-${noticeId}`;

/** A header value must be one line: CR and LF are refused, not replaced (a value that has them is a bug or an attack). */
export function assertSingleLine(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('header value has a line break');
  return value;
}

export interface IncidentMessage {
  subject: string;
  text: string;
  html: string;
  inAppTitle: string;
  inAppBody: string;
  path: string;
}

export function describeVendorIncident(input: {
  vendorName: string;
  title: string;
  sourceUrl: string;
  confidence: 'confirmed' | 'suspected';
  incidentId: string;
  teamId: string;
  /** The vendor's domains: a confirmed incident links to its source only when the link is on one of them. */
  domains: readonly string[];
  steps: readonly PlaybookStep[];
}): IncidentMessage {
  const vendor = cleanText(input.vendorName).slice(0, 80);
  const title = cleanText(input.title);
  const confirmed = input.confidence === 'confirmed';
  const path = `/dashboard/vendors?team=${input.teamId}&incident=${input.incidentId}`;
  const headline = confirmed
    ? `${vendor} has reported a security incident in an official notice.`
    : `Ceviora found a news report suggesting that ${vendor} may have been breached (unconfirmed).`;
  const lines = [headline];
  // A news title that names the vendor is often about one of its customers
  if (!confirmed)
    lines.push(
      `It may be about a customer of ${vendor}, not ${vendor} itself.`
    );
  lines.push(`Title: ${title}`);
  // The e-mail is built from stored data, but it is checked again here: a confirmed link is the vendor's own or none
  const link = confirmed
    ? httpsUrlOnDomains(input.sourceUrl, input.domains)
    : httpsUrlOrNull(input.sourceUrl);
  if (link) lines.push(`Source: ${link}`);
  lines.push(
    confirmed
      ? `Review the credentials you have given ${vendor} (API keys, OAuth connections, tokens) and revoke them if needed.`
      : `Check the source to see whether the credentials you have given ${vendor} (API keys, OAuth connections, tokens) are affected.`
  );
  const stepLines: string[] = [];
  if (input.steps.length > 0) {
    stepLines.push('How to revoke:');
    input.steps.forEach((step, i) => {
      stepLines.push(`${i + 1}. ${step.text}`);
      if (step.url) stepLines.push(`   ${step.url}`);
    });
    stepLines.push(
      `These steps are not from ${vendor} and may be out of date. Check its documentation before you act.`
    );
  }
  const inApp = [...lines, ...stepLines].join('\n');
  const text = [
    ...lines,
    ...stepLines,
    `View in Ceviora: ${mailLink(path, 'open Ceviora, then Vendors → the incident')}`,
  ].join('\n');
  return {
    subject: assertSingleLine(
      `[Ceviora] ${vendor}: ${confirmed ? 'security incident reported' : 'possible breach (unconfirmed)'}`
    ),
    text,
    html: textToMailHtml(text),
    inAppTitle: assertSingleLine(
      `${vendor}: ${confirmed ? 'security incident' : 'possible breach'}`
    ),
    inAppBody: inApp,
    path,
  };
}

export const PENDING_PAIR_BATCH = 500;

/**
 * Creates the missing notices: a row for every (active team, incident of a vendor the team still uses) that has none,
 * for incidents published within NOTICE_MAX_AGE_MS. The selection is by `NOT EXISTS`, so what was done drops out of it
 * and the loop simply runs until nothing is left (no page is skipped, and unrelated incidents never take a slot).
 * Returns how many notices it created.
 */
export async function createPendingNotices(
  db: PrismaClient,
  now: Date = new Date()
): Promise<number> {
  const since = new Date(now.getTime() - NOTICE_MAX_AGE_MS);
  let total = 0;
  for (;;) {
    const pairs = await db.$queryRaw<
      Array<{ teamId: string; incidentId: string }>
    >(Prisma.sql`
      SELECT tv."teamId" AS "teamId", i.id AS "incidentId"
      FROM vendor_incidents i
      JOIN team_vendors tv ON tv."vendorId" = i."vendorId" AND tv."deletedAt" IS NULL
      JOIN teams t ON t.id = tv."teamId" AND t."isActive" AND t."deletedAt" IS NULL
      WHERE i."publishedAt" >= ${since} AND i."publishedAt" <= ${now}
        AND NOT EXISTS (
          SELECT 1 FROM team_incident_notices n WHERE n."teamId" = tv."teamId" AND n."incidentId" = i.id)
      ORDER BY i."publishedAt" DESC, i.id, tv."teamId"
      LIMIT ${PENDING_PAIR_BATCH}`);
    if (pairs.length === 0) return total;
    const result = await db.teamIncidentNotice.createMany({
      data: pairs,
      skipDuplicates: true,
    });
    total += result.count;
    // Nothing was created although pairs were found (another process created them first): stop instead of spinning
    if (result.count === 0) return total;
  }
}

const auditDetailsSchema = z.strictObject({
  teamId: z.string(),
  incidentId: z.string(),
  deliveredTargets: z.array(z.string()),
  delivered: z.boolean(),
  deliveredAt: z.string().optional(),
  nobodyToNotify: z.boolean().optional(),
  expired: z.boolean().optional(),
});

/** The delivery record of a notice (created when missing). A row that is not this notice's, or does not parse, throws. */
async function ensureAuditRow(
  db: PrismaClient,
  noticeId: string,
  teamId: string,
  incidentId: string
): Promise<string[]> {
  const id = auditIdOf(noticeId);
  try {
    await db.auditLog.create({
      data: {
        id,
        userId: null,
        action: VENDOR_NOTICE_ACTION,
        resource: VENDOR_NOTICE_RESOURCE,
        resourceId: noticeId,
        details: { teamId, incidentId, deliveredTargets: [], delivered: false },
      },
    });
  } catch (error) {
    // The row exists already (an earlier run): that is the state to continue from
    if (errorCode(error) !== 'P2002') throw error;
  }
  const row = await db.auditLog.findUniqueOrThrow({
    where: { id },
    select: { action: true, resourceId: true, details: true },
  });
  if (row.action !== VENDOR_NOTICE_ACTION || row.resourceId !== noticeId)
    throw new Error("delivery record is not this notice's");
  const details = auditDetailsSchema.parse(row.details);
  if (details.teamId !== teamId || details.incidentId !== incidentId)
    throw new Error('delivery record names another notice');
  return details.deliveredTargets;
}

async function recordReached(
  db: PrismaClient,
  noticeId: string,
  target: string
): Promise<void> {
  const id = auditIdOf(noticeId);
  await db.$executeRaw`UPDATE audit_logs SET details = jsonb_set(details, '{deliveredTargets}', COALESCE(details->'deliveredTargets', '[]'::jsonb) || to_jsonb(${target}::text)) WHERE id = ${id}`;
}

async function markDelivered(
  db: PrismaClient,
  noticeId: string,
  now: Date,
  extra: Record<string, unknown> = {}
) {
  const id = auditIdOf(noticeId);
  const patch = JSON.stringify({
    delivered: true,
    deliveredAt: now.toISOString(),
    ...extra,
  });
  await db.$executeRaw`UPDATE audit_logs SET details = details || ${patch}::jsonb WHERE id = ${id}`;
  await db.teamIncidentNotice.updateMany({
    where: { id: noticeId, notifiedAt: null },
    data: { notifiedAt: now },
  });
}

export interface DeliverResult {
  considered: number;
  delivered: number;
  incomplete: number;
  skipped: number;
}

/** How far back the expiry log looks (the incident's age beyond NOTICE_MAX_AGE_MS). Older rows are not looked at. */
export const EXPIRY_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * A notice that was never delivered and whose incident is now too old to announce is given up on. It is logged once as
 * an error (`expired: true` on its delivery record is the mark that it was). Returns how many were logged this time.
 */
export async function logExpiredNotices(
  db: PrismaClient,
  now: Date = new Date()
): Promise<number> {
  const expired = await db.teamIncidentNotice.findMany({
    where: {
      notifiedAt: null,
      incident: {
        publishedAt: {
          lt: new Date(now.getTime() - NOTICE_MAX_AGE_MS),
          gte: new Date(now.getTime() - EXPIRY_LOOKBACK_MS),
        },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: NOTICE_BATCH,
    select: { id: true, teamId: true, incidentId: true },
  });
  let logged = 0;
  for (const n of expired) {
    await ensureAuditRow(db, n.id, n.teamId, n.incidentId);
    const patch = JSON.stringify({ expired: true });
    const changed =
      await db.$executeRaw`UPDATE audit_logs SET details = details || ${patch}::jsonb WHERE id = ${auditIdOf(n.id)} AND COALESCE(details->>'expired', 'false') <> 'true'`;
    if (changed > 0) {
      logged += 1;
      logger.error(
        'Vendor incident notice expired undelivered: the team was never told',
        {
          metadata: {
            noticeId: n.id,
            teamId: n.teamId,
            incidentId: n.incidentId,
          },
        }
      );
    }
  }
  return logged;
}

const defaultMailer: Mailer = message => EmailService.sendEmail(message);
const defaultSignal: Signal = (userId, event, data) =>
  emitToUserAnyProcess(userId, event, data);

/**
 * Delivers every pending notice. One notice's failure does not stop the others; a notice that was not fully delivered
 * keeps `notifiedAt` null and is tried again by the next run (until its incident is older than NOTICE_MAX_AGE_MS).
 */
export async function deliverPendingNotices(
  db: PrismaClient,
  deps: NotifyDeps = {}
): Promise<DeliverResult> {
  const now = deps.now ?? new Date();
  const sendEmail = deps.sendEmail ?? defaultMailer;
  const signal = deps.signal ?? defaultSignal;
  const result: DeliverResult = {
    considered: 0,
    delivered: 0,
    incomplete: 0,
    skipped: 0,
  };

  const since = new Date(now.getTime() - NOTICE_MAX_AGE_MS);
  // Keyset on (createdAt, id), not a Prisma cursor: a delivered notice leaves the result set, and a cursor row that is no
  // longer in it would make `skip: 1` skip a notice that was never looked at
  let after: { createdAt: Date; id: string } | null = null;
  for (;;) {
    const notices = await db.teamIncidentNotice.findMany({
      where: {
        notifiedAt: null,
        incident: { publishedAt: { gte: since } },
        team: { isActive: true, deletedAt: null },
        ...(after
          ? {
              OR: [
                { createdAt: { gt: after.createdAt } },
                { createdAt: after.createdAt, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: NOTICE_BATCH,
      select: {
        id: true,
        createdAt: true,
        teamId: true,
        incident: {
          select: {
            id: true,
            vendorId: true,
            title: true,
            sourceUrl: true,
            confidence: true,
            vendor: {
              select: {
                displayName: true,
                domains: true,
                revokePlaybook: true,
              },
            },
          },
        },
      },
    });

    for (const notice of notices) {
      result.considered += 1;
      const { incident } = notice;
      try {
        // The team must still use the vendor now (a removed vendor is a `deletedAt`, the row stays)
        const stillUsed = await db.teamVendor.findFirst({
          where: {
            teamId: notice.teamId,
            vendorId: incident.vendorId,
            deletedAt: null,
          },
          select: { id: true },
        });
        if (!stillUsed) {
          result.skipped += 1;
          continue;
        }
        const members = await db.teamMember.findMany({
          where: {
            teamId: notice.teamId,
            leftAt: null,
            user: { deletedAt: null },
          },
          select: {
            role: true,
            user: { select: { id: true, email: true, emailVerified: true } },
          },
        });
        const reached = new Set(
          await ensureAuditRow(db, notice.id, notice.teamId, incident.id)
        );

        // A playbook that does not parse is not shown (fail-closed); the incident is still announced
        const playbook = parseRevokePlaybook(
          incident.vendor.revokePlaybook,
          incident.vendor.domains
        );
        if (!playbook.ok)
          logger.warn(
            'Vendor revoke playbook does not parse; notice sent without steps',
            {
              metadata: { vendorId: incident.vendorId },
            }
          );
        const message = describeVendorIncident({
          vendorName: incident.vendor.displayName,
          title: incident.title,
          sourceUrl: incident.sourceUrl,
          confidence: incident.confidence,
          incidentId: incident.id,
          teamId: notice.teamId,
          domains: parseDomains(incident.vendor.domains) ?? [],
          steps: playbook.ok ? playbook.value : [],
        });

        // Only a confirmed incident is mailed, to the verified OWNER / ADMIN who have not switched e-mail off on the
        // settings screen (ADR-0031); one query per notice
        const mailable = await mailableUserIds(
          db,
          members
            .filter(m => m.role === 'OWNER' || m.role === 'ADMIN')
            .map(m => m.user),
          { enabled: incident.confidence === 'confirmed' }
        );
        let failed = 0;
        const stored: Array<{ userId: string; id: string }> = [];
        const done = async (userId: string, channel: Channel) => {
          reached.add(`${userId}:${channel}`);
          await recordReached(db, notice.id, `${userId}:${channel}`).catch(
            error =>
              logger.error(
                'Could not record a delivered target; it may be sent again',
                { metadata: { noticeId: notice.id, userId, channel } },
                error as Error
              )
          );
        };
        for (const { user } of members) {
          if (mailable.has(user.id) && !reached.has(`${user.id}:email`)) {
            try {
              const sent = await sendEmail({
                to: user.email,
                subject: message.subject,
                html: message.html,
                text: message.text,
              });
              if (!sent.success)
                throw new Error(sent.error ?? 'email not sent');
              await done(user.id, 'email');
            } catch (error) {
              failed += 1;
              logger.error(
                'Vendor incident e-mail failed',
                { metadata: { noticeId: notice.id, userId: user.id } },
                error as Error
              );
            }
          }
          if (!reached.has(`${user.id}:in_app`)) {
            try {
              const saved = await saveUserNotification(db, user.id, {
                type: VENDOR_INCIDENT_NOTIFICATION_TYPE,
                severity:
                  incident.confidence === 'confirmed' ? 'HIGH' : 'MEDIUM',
                title: message.inAppTitle,
                body: message.inAppBody,
                link: message.path,
                metadata: { teamId: notice.teamId, incidentId: incident.id },
                dedupeKey: notice.id,
              });
              stored.push({ userId: user.id, id: saved.id });
              await done(user.id, 'in_app');
            } catch (error) {
              failed += 1;
              logger.error(
                'Vendor incident in-app notification failed',
                { metadata: { noticeId: notice.id, userId: user.id } },
                error as Error
              );
            }
          }
        }
        // Best effort: the row is the notification, the event only tells an open browser to read the bell again
        await Promise.allSettled(
          stored.map(s =>
            signal(s.userId, 'notification', {
              kind: 'user-notification',
              id: s.id,
            })
          )
        );

        // Slack and webhook (ADR-0031 section 4): after the required sends, before the completion mark. It only adds
        // outbox rows (one per destination, the same rows on a second run) and never waits for the queue or throws
        await enqueueExternalNotifications(db, {
          teamId: notice.teamId,
          incidentKey: `vendor-notice-${notice.id}`,
          type: VENDOR_INCIDENT_NOTIFICATION_TYPE,
          severity: incident.confidence === 'confirmed' ? 'HIGH' : 'MEDIUM',
          title: message.inAppTitle,
          text: message.inAppBody,
          path: message.path,
          data: { teamId: notice.teamId, incidentId: incident.id },
        });

        if (failed === 0) {
          await markDelivered(
            db,
            notice.id,
            now,
            members.length === 0 ? { nobodyToNotify: true } : {}
          );
          result.delivered += 1;
        } else {
          result.incomplete += 1;
        }
      } catch (error) {
        result.incomplete += 1;
        logger.error(
          'Vendor incident notice could not be delivered',
          { metadata: { noticeId: notice.id } },
          error as Error
        );
      }
    }
    if (notices.length < NOTICE_BATCH) break;
    const last = notices[notices.length - 1]!;
    after = { createdAt: last.createdAt, id: last.id };
  }
  await logExpiredNotices(db, now).catch(error =>
    logger.error(
      'Could not log expired vendor incident notices',
      {},
      error as Error
    )
  );
  return result;
}

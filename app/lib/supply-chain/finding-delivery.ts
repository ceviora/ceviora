/**
 * ADR-0023 section 5 (P1-B): the delivery of the finding notifications (a compromised or a vulnerable version of a
 * dependency), run by the `supply-chain-notify` worker as the job `finding-deliver`.
 *
 * The job carries only `{ projectId }`. What to send is read from `project_findings` when the job runs, by the
 * predicate of the ADR (`findingNeedsNotice`): not resolved, and never notified, or notified before the last reopen and
 * more than 24 hours ago, and opened since `SUPPLY_CHAIN_FINDING_NOTIFY_SINCE`. So a job that was lost, that failed, or
 * that ran before the finding was committed loses nothing: the sweep adds it again while a row still matches. At most
 * FINDING_BATCH rows are read per run, malicious first (a pile of waiting vulnerable rows never hides a new malicious
 * one); the rest is left for the next job.
 *
 * - One run per project at a time: it holds `pg_try_advisory_xact_lock` of the project (a second run fails with
 *   `FindingDeliveryBusy` and BullMQ retries it), so two jobs never send the same set twice at once.
 * - malicious: e-mail (verified addresses only, and at most MAX_EMAIL_BATCHES_PER_HOUR batches per project per hour, the
 *   rest in-app only) and in-app, to the OWNER / ADMIN of the team.
 * - vulnerable: in-app only, and one notification per project per hour (the rows that wait stay un-notified; the next
 *   job after the hour takes them all).
 * - `notifiedAt` is set after the send, only for the rows as they were read: `WHERE id = ? AND "openedAt" = <read>
 *   AND <predicate>`. A reopen (or a resolve) during the send leaves the row for the next job.
 *
 * Delivery is at-least-once. A destination is reached once per set of findings: the in-app row's `dedupeKey` is made of
 * the project, the kind, the user and a digest of the set (finding ids with their `openedAt`), NOT of the job, so a
 * second job (a retry, the sweep, a signal that arrived after the first job completed) that reads the same set sends
 * nothing to a user who has the row. The e-mail is sent before the in-app row is saved, so a row means "reached".
 * What can still be sent twice: the e-mail to a user whose in-app save failed after the e-mail was sent (the retry finds
 * no row and mails again), and the e-mail of a process that died between the two.
 *
 * Everything that comes from OSV (the summary, the advisory id, the package name, the version) is untrusted: it is cut,
 * stripped of control and invisible characters (CR / LF too, so nothing reaches an e-mail header) and escaped for the
 * HTML part.
 */
import { ADVISORY_ATTRIBUTION } from './advisory-attribution';
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { mailableUserIds } from '@/app/lib/notifications/delivery-preferences';
import { MAX_EMAIL_BATCHES_PER_HOUR } from '@/app/lib/supply-chain/email-cap';
import { logger } from '@/app/lib/monitoring/logger';
import { EmailService } from '@/app/lib/services/email';
import {
  FINDING_NOTIFICATION_TYPE,
  saveUserNotification,
  BODY_MAX as EXTERNAL_TEXT_MAX,
  truncateToColumn,
} from '@/app/lib/notifications/user-notifications';
import { enqueueExternalNotifications } from '@/app/lib/notifications/external-outbox';
import { emitToUserAnyProcess } from './in-app-emitter';
import { findingNotifyConfig } from './finding-notify-config';
import { recordFindingNotification, type FindingNotifyKind } from './metrics';
import {
  addFindingJob,
  currentNotifyQueue,
  type NotifyQueue,
} from './notify-queue';
import { recipients, SUSPICIOUS_RESOURCE } from './suspicious';
import { textToMailHtml } from '@/app/lib/text/html-escape';
import { replaceUnsafe } from './text-safety';
import { mailLink } from '@/app/lib/notifications/mail-link';
import { storedRank } from './cvss';

export const FINDING_BATCH = 200;
export const FINDING_SWEEP_PROJECTS = 200;
export const EMAIL_WINDOW_MS = 60 * 60 * 1000;
/** The transaction that holds the project lock stays open for the whole run (it runs nothing itself). */
const LOCK_TX_TIMEOUT_MS = 5 * 60 * 1000;
/** `audit_logs.action` of a malicious finding whose e-mail failed on the last attempt (read by the gauge). */
export const FINDING_EMAIL_FAILED_ACTION = 'supply_chain.finding.email_failed';
/** A notified-then-reopened finding is told again only after this long (ADR-0023). */
export const RENOTIFY_AFTER_MS = 24 * 60 * 60 * 1000;
/** At most one vulnerable notification per project in this window. */
export const VULNERABLE_WINDOW_MS = 60 * 60 * 1000;
const LISTED_FINDINGS = 10;
/** The advisory ids named on the line of a version; the rest is counted (`+N more`). */
const LISTED_ADVISORY_IDS = 2;
const NAME_MAX = 100;
const ID_MAX = 64;
const SUMMARY_MAX = 200;
const PROJECT_NAME_MAX = 100;

/** `f` is the alias of project_findings. The ADR's predicate; `now` is injected so that a test is deterministic. */
export function findingNeedsNotice(now: Date): Prisma.Sql {
  const cutoff = new Date(now.getTime() - RENOTIFY_AFTER_MS).toISOString();
  return Prisma.sql`f."resolvedAt" IS NULL AND (f."notifiedAt" IS NULL OR (f."notifiedAt" < f."openedAt" AND f."notifiedAt" < ${cutoff}::timestamp))`;
}

/** Text from outside: no control or invisible characters, single spaces, at most `max` code points. */
export function plain(text: string | null | undefined, max: number): string {
  const clean = replaceUnsafe(text ?? '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const chars = Array.from(clean);
  return chars.length > max
    ? `${chars.slice(0, max - 1).join('')}…`
    : chars.join('');
}

/** A version in a message: only what a version is made of, cut short (the advisory's author chooses the string). */
export function safeVersion(version: string): string {
  return version.replace(/[^0-9A-Za-z.+-]/g, '?').slice(0, 40);
}

export interface FindingRow {
  id: string;
  advisoryId: string;
  /** Always read from the database. Required: a query that forgets to SELECT it must not type-check. */
  ecosystem: string;
  name: string;
  version: string;
  isMalicious: boolean;
  openedAt: Date;
  summary: string | null;
  /** The advisory's severity rank at the time of the notice (`osv_advisories.severity`; only 1 to 4 counts). */
  severity?: number | null;
}

/**
 * The severity of a notice (ADR-0023 section 5): CRITICAL for malicious; for vulnerable, HIGH when a row of the batch
 * is High or Critical now (read from the advisory, never the copy on the finding), else MEDIUM. It is only raised.
 */
export function noticeSeverity(
  kind: 'malicious' | 'vulnerable',
  rows: readonly Pick<FindingRow, 'isMalicious' | 'severity'>[]
): 'CRITICAL' | 'HIGH' | 'MEDIUM' {
  if (kind === 'malicious') return 'CRITICAL';
  return rows.some(r => !r.isMalicious && (storedRank(r.severity) ?? 0) >= 3)
    ? 'HIGH'
    : 'MEDIUM';
}

export type FindingOutcome =
  | { status: 'disabled' }
  | { status: 'none' }
  /** There are findings to tell but nobody to tell (the team is inactive or has no OWNER / ADMIN): nothing is marked. */
  | { status: 'nobody' }
  | { status: 'done'; malicious: number; vulnerable: number; waiting: number };

/** Another run holds the project's lock: the job is retried. */
export class FindingDeliveryBusy extends Error {
  constructor(projectId: string) {
    super(`finding notification of project ${projectId} is already running`);
    this.name = 'FindingDeliveryBusy';
  }
}

export class FindingDeliveryIncomplete extends Error {
  constructor(public readonly failed: number) {
    super(`finding notification not delivered to ${failed} target(s)`);
    this.name = 'FindingDeliveryIncomplete';
  }
}

export const findingLockName = (projectId: string) =>
  `finding-notify:${projectId}`;

/** The identity of a set of findings: the same findings opened at the same times give the same digest. */
export function findingSetDigest(rows: readonly FindingRow[]): string {
  return createHash('sha256')
    .update(
      rows
        .map(r => `${r.id}@${r.openedAt.toISOString()}`)
        .sort()
        .join(',')
    )
    .digest('hex')
    .slice(0, 32);
}

export const findingDedupeKey = (
  projectId: string,
  kind: FindingNotifyKind,
  userId: string,
  digest: string
) =>
  `finding-${projectId}-${kind === 'malicious' ? 'm' : 'v'}-${userId}-${digest}`;

const versionKey = (r: FindingRow) =>
  JSON.stringify([r.ecosystem, r.name, r.version]);

/**
 * The rows of this run, by the class of their version (as the inbox does): a version with a malicious advisory is one
 * malicious version and all its rows go to the malicious notification; the other versions are vulnerable. So a version
 * with both kinds of advisory is told once, as malicious, and never as vulnerable. The order of the rows is kept.
 */
export function splitByVersionClass(rows: readonly FindingRow[]): {
  malicious: FindingRow[];
  vulnerable: FindingRow[];
} {
  const maliciousVersions = new Set(
    rows.filter(r => r.isMalicious).map(versionKey)
  );
  const malicious: FindingRow[] = [];
  const vulnerable: FindingRow[] = [];
  for (const r of rows)
    (maliciousVersions.has(versionKey(r)) ? malicious : vulnerable).push(r);
  return { malicious, vulnerable };
}

/** The rows of one version (ecosystem, name, version) together, in the order the versions first appear. */
function groupByVersion(rows: readonly FindingRow[]): FindingRow[][] {
  const versions = new Map<string, FindingRow[]>();
  for (const r of rows) {
    const key = versionKey(r);
    const group = versions.get(key);
    if (group) group.push(r);
    else versions.set(key, [r]);
  }
  return [...versions.values()];
}

export { ADVISORY_ATTRIBUTION };

export function describeFindings(
  kind: FindingNotifyKind,
  projectName: string,
  rows: readonly FindingRow[],
  projectId: string
) {
  const name = plain(projectName, PROJECT_NAME_MAX);
  const path = `/dashboard/projects/${projectId}`;
  const groups = groupByVersion(rows);
  let summaryShown = false;
  const listed = groups.slice(0, LISTED_FINDINGS).map(group => {
    const first = group[0]!;
    const shown = group.slice(0, LISTED_ADVISORY_IDS);
    const ids = [
      ...shown.map(r => plain(r.advisoryId, ID_MAX)),
      ...(group.length > shown.length
        ? [`+${group.length - shown.length} more`]
        : []),
    ].join(', ');
    const summary = plain(first.summary, SUMMARY_MAX);
    if (summary) summaryShown = true;
    return (
      `- ${plain(first.name, NAME_MAX)}@${safeVersion(first.version)} (${ids})` +
      (summary ? ` ${summary}` : '')
    );
  });
  const more =
    groups.length > LISTED_FINDINGS
      ? [`and ${groups.length - LISTED_FINDINGS} more`]
      : [];
  const count = groups.length;
  const head =
    kind === 'malicious'
      ? `Found ${count} compromised (malicious) ${count === 1 ? 'version' : 'versions'} in the dependencies of project ${name}. ${count === 1 ? 'It' : 'They'} may already have been installed.`
      : `Found ${count} vulnerable ${count === 1 ? 'version' : 'versions'} in the dependencies of project ${name}.`;
  const body = [head, ...listed, ...more].join('\n');
  const attribution = summaryShown ? ADVISORY_ATTRIBUTION : null;
  return {
    subject:
      kind === 'malicious'
        ? `[Ceviora] Compromised dependency in project ${name}`
        : `[Ceviora] Vulnerable dependency in project ${name}`,
    title:
      kind === 'malicious'
        ? `Compromised dependency (${name})`
        : `Vulnerable dependency (${name})`,
    text: `${body}\nDetails: ${mailLink(path, 'open Ceviora, then Projects → the project')}${attribution ? `\n${attribution}` : ''}`,
    inApp: body,
    /** The attribution line when a summary is listed, else null. */
    attribution,
    /**
     * The text for Slack and webhooks: the in-app text, cut so that the attribution line always fits whole after it
     * within the outbox limit (#386 CRO-1, LCC-2).
     */
    external: attribution
      ? `${truncateToColumn(body, EXTERNAL_TEXT_MAX - 1 - Array.from(attribution).length)}\n${attribution}`
      : body,
    path,
  };
}

async function readCandidates(
  db: PrismaClient,
  projectId: string,
  since: Date,
  now: Date
): Promise<FindingRow[]> {
  // Malicious first: waiting vulnerable rows (held for the hour) must not fill the batch and hide a new malicious one
  return db.$queryRaw<FindingRow[]>`
    SELECT f.id, f."advisoryId", f.ecosystem, f.name, f.version, f."isMalicious", f."openedAt", a.summary, a.severity
    FROM project_findings f
    JOIN osv_advisories a ON a.id = f."advisoryId"
    WHERE f."projectId" = ${projectId}
      AND f."openedAt" >= ${since.toISOString()}::timestamp
      AND ${findingNeedsNotice(now)}
    ORDER BY f."isMalicious" DESC, f."openedAt" ASC, f.id ASC
    LIMIT ${FINDING_BATCH}`;
}

/**
 * Sets `notifiedAt` on the rows as they were read; a row reopened or resolved since is left. Returns the count set.
 * The mark is `GREATEST(now, openedAt)`: the worker's clock may be behind the clock that wrote `openedAt` (the web
 * process, another host), and a mark earlier than `openedAt` would read as "notified before the reopen".
 */
export async function markNotified(
  db: PrismaClient,
  rows: readonly FindingRow[],
  now: Date
): Promise<number> {
  if (rows.length === 0) return 0;
  return db.$executeRaw`
    UPDATE project_findings f SET "notifiedAt" = GREATEST(${now.toISOString()}::timestamp, f."openedAt")
    FROM unnest(${rows.map(r => r.id)}::text[], ${rows.map(r => r.openedAt.toISOString())}::timestamp[])
      AS c(id, "openedAt")
    WHERE f.id = c.id AND f."openedAt" = c."openedAt" AND ${findingNeedsNotice(now)}`;
}

/**
 * Whether a vulnerable notification of ANOTHER set already went out within the hour. The rows of this very set (a retry
 * that finishes what it started) do not count: their key ends with this set's digest.
 */
async function vulnerableSentRecently(
  db: PrismaClient,
  projectId: string,
  digest: string,
  now: Date
): Promise<boolean> {
  const since = new Date(now.getTime() - VULNERABLE_WINDOW_MS);
  const rows = await db.$queryRaw<Array<{ one: number }>>`
    SELECT 1 AS one FROM user_notifications
    WHERE type = ${FINDING_NOTIFICATION_TYPE}
      AND "dedupeKey" LIKE ${`finding-${projectId}-v-%`}
      AND "dedupeKey" NOT LIKE ${`%-${digest}`}
      AND "createdAt" > ${since.toISOString()}::timestamp
    LIMIT 1`;
  return rows.length > 0;
}

/** How many malicious batches of the project (other than this set) were notified within the hour. */
async function maliciousBatchesRecently(
  db: PrismaClient,
  projectId: string,
  digest: string,
  now: Date
): Promise<number> {
  const since = new Date(now.getTime() - EMAIL_WINDOW_MS);
  const [row] = await db.$queryRaw<Array<{ count: number }>>`
    SELECT count(DISTINCT right("dedupeKey", 32))::int AS count FROM user_notifications
    WHERE type = ${FINDING_NOTIFICATION_TYPE}
      AND "dedupeKey" LIKE ${`finding-${projectId}-m-%`}
      AND "dedupeKey" NOT LIKE ${`%-${digest}`}
      AND "createdAt" > ${since.toISOString()}::timestamp`;
  return row?.count ?? 0;
}

async function notifyGroup(
  db: PrismaClient,
  o: {
    kind: FindingNotifyKind;
    projectId: string;
    target: NonNullable<Awaited<ReturnType<typeof recipients>>>;
    rows: readonly FindingRow[];
    finalAttempt: boolean;
    now: Date;
  }
): Promise<{ failed: number }> {
  const { kind, target, rows } = o;
  const digest = findingSetDigest(rows);
  const message = describeFindings(kind, target.name, rows, o.projectId);
  const html = textToMailHtml(message.text);
  // A burst of compromised findings must not become a burst of mail: past the cap the batch is in-app only
  const mailAllowed =
    kind === 'malicious' &&
    (await maliciousBatchesRecently(db, o.projectId, digest, o.now)) <
      MAX_EMAIL_BATCHES_PER_HOUR;
  if (kind === 'malicious' && !mailAllowed)
    logger.warn(
      'Finding e-mail suppressed: the project is over its hourly cap',
      {
        metadata: { projectId: o.projectId },
      }
    );
  // Verified addresses of people who have not switched e-mail off on the settings screen (ADR-0031); one query
  const mailable = await mailableUserIds(db, target.users, {
    enabled: mailAllowed,
  });
  const stored: Array<{ userId: string; id: string }> = [];
  let failed = 0;
  for (const user of target.users) {
    const dedupeKey = findingDedupeKey(o.projectId, kind, user.id, digest);
    const done = await db.userNotification.findUnique({
      where: {
        userId_type_dedupeKey: {
          userId: user.id,
          type: FINDING_NOTIFICATION_TYPE,
          dedupeKey,
        },
      },
      select: { id: true },
    });
    if (done) continue; // reached by an earlier run that read the same set
    let emailFailed = false;
    if (mailable.has(user.id)) {
      try {
        const sent = await EmailService.sendEmail({
          to: user.email,
          subject: message.subject,
          html,
          text: message.text,
        });
        if (!sent.success) throw new Error(sent.error ?? 'email not sent');
        recordFindingNotification('email', 'delivered', kind);
      } catch (error) {
        emailFailed = true;
        recordFindingNotification('email', 'failed', kind);
        logger.error(
          'Finding e-mail notification failed',
          {
            metadata: {
              projectId: o.projectId,
              userId: user.id,
              finalAttempt: o.finalAttempt,
            },
          },
          error as Error
        );
      }
      // Saving the in-app row would make the retry skip this user: while there are attempts left, save it only
      // after the e-mail was sent; on the last attempt the in-app notification is still better than nothing, and
      // the lost e-mail is written down (audit row, read by the gauge) so that it is not silent
      if (emailFailed && !o.finalAttempt) {
        failed += 1;
        continue;
      }
      if (emailFailed)
        await db.auditLog
          .create({
            data: {
              userId: null,
              action: FINDING_EMAIL_FAILED_ACTION,
              resource: SUSPICIOUS_RESOURCE,
              resourceId: o.projectId,
              details: {
                projectId: o.projectId,
                recipientId: user.id,
                findingIds: rows.slice(0, 20).map(r => r.id),
              },
            },
          })
          .catch(error =>
            logger.error(
              'Could not record the failed finding e-mail',
              { metadata: { projectId: o.projectId, userId: user.id } },
              error as Error
            )
          );
    }
    try {
      const saved = await saveUserNotification(db, user.id, {
        type: FINDING_NOTIFICATION_TYPE,
        severity: noticeSeverity(kind, rows),
        title: message.title,
        body: message.inApp,
        link: message.path,
        metadata: {
          projectId: o.projectId,
          findingIds: rows.slice(0, 20).map(r => r.id),
        },
        dedupeKey,
      });
      recordFindingNotification('in_app', 'delivered', kind);
      stored.push({ userId: user.id, id: saved.id });
    } catch (error) {
      // After an e-mail that was sent this leaves no row: the retry mails this user again (at-least-once)
      failed += 1;
      recordFindingNotification('in_app', 'failed', kind);
      logger.error(
        'Finding in-app notification failed',
        { metadata: { projectId: o.projectId, userId: user.id } },
        error as Error
      );
    }
  }
  // Slack and webhook (ADR-0031 section 4): after the required sends, before `notifiedAt` is set. It only adds outbox
  // rows (one per destination and set, the same rows on a retry) and never waits for the queue or throws
  await enqueueExternalNotifications(db, {
    teamId: target.teamId,
    incidentKey: `finding-${o.projectId}-${kind === 'malicious' ? 'm' : 'v'}-${digest}`,
    type: FINDING_NOTIFICATION_TYPE,
    severity: noticeSeverity(kind, rows),
    title: message.title,
    text: message.external,
    path: message.path,
    data: { projectId: o.projectId },
  });
  // Best effort, as the suspicious notification: the row is the notification, the event only asks the browser to read
  const signals = await Promise.allSettled(
    stored.map(({ userId, id }) =>
      emitToUserAnyProcess(userId, 'notification', {
        kind: 'user-notification',
        id,
      })
    )
  );
  signals.forEach((result, i) => {
    if (result.status === 'rejected')
      logger.warn('Could not signal a stored notification to the browser', {
        metadata: {
          projectId: o.projectId,
          userId: stored[i]!.userId,
          error: (result.reason as Error).message,
        },
      });
  });
  return { failed };
}

/**
 * Runs `fn` while holding the project's advisory lock. The lock belongs to a transaction that does nothing else (the
 * work uses the pool, so a slow SMTP never holds a statement open); it is released when the transaction ends.
 */
async function withProjectLock<T>(
  db: PrismaClient,
  projectId: string,
  fn: () => Promise<T>
): Promise<T> {
  return db.$transaction(
    async tx => {
      const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${findingLockName(projectId)}, 0)) AS locked`;
      if (!row?.locked) throw new FindingDeliveryBusy(projectId);
      return fn();
    },
    { maxWait: 5000, timeout: LOCK_TX_TIMEOUT_MS }
  );
}

/**
 * One attempt of a `finding-deliver` job. Throws `FindingDeliveryIncomplete` when a destination was not reached and
 * attempts are left (BullMQ retries); on the last attempt the rows that were reached are marked and the rest waits for
 * the sweep. Throws `FindingDeliveryBusy` when another run of the project is in progress.
 */
export async function deliverFindings(
  db: PrismaClient,
  projectId: string,
  opts: { finalAttempt: boolean; now?: Date }
): Promise<FindingOutcome> {
  const config = findingNotifyConfig();
  if (!config.enabled) return { status: 'disabled' };
  return withProjectLock(db, projectId, () =>
    deliverLocked(db, projectId, config.since, opts)
  );
}

async function deliverLocked(
  db: PrismaClient,
  projectId: string,
  since: Date,
  opts: { finalAttempt: boolean; now?: Date }
): Promise<FindingOutcome> {
  const now = opts.now ?? new Date();
  const rows = await readCandidates(db, projectId, since, now);
  if (rows.length === 0) return { status: 'none' };

  const target = await recipients(db, projectId);
  if (!target || target.users.length === 0) {
    const project = await db.supplyChainProject.findUnique({
      where: { id: projectId },
      select: { deletedAt: true },
    });
    if (!project || project.deletedAt) {
      // A deleted project: there will never be anybody to tell
      await markNotified(db, rows, now);
      return { status: 'done', malicious: 0, vulnerable: 0, waiting: 0 };
    }
    // An inactive team or one without an OWNER / ADMIN may get one again: leave the rows (the sweep skips such
    // projects, so this does not repeat every two minutes) and say so
    recordFindingNotification(
      'internal',
      'failed',
      rows.some(r => r.isMalicious) ? 'malicious' : 'vulnerable'
    );
    logger.warn('Finding notification has nobody to notify; left pending', {
      metadata: { projectId, findings: rows.length },
    });
    return { status: 'nobody' };
  }

  const { malicious, vulnerable: candidates } = splitByVersionClass(rows);
  let vulnerable = candidates;
  let waiting = 0;
  if (
    vulnerable.length > 0 &&
    (await vulnerableSentRecently(
      db,
      projectId,
      findingSetDigest(vulnerable),
      now
    ))
  ) {
    waiting = vulnerable.length;
    vulnerable = [];
  }

  const reached: FindingRow[] = [];
  let failed = 0;
  for (const [kind, group] of [
    ['malicious', malicious],
    ['vulnerable', vulnerable],
  ] as const) {
    if (group.length === 0) continue;
    const result = await notifyGroup(db, {
      kind,
      projectId,
      target,
      rows: group,
      finalAttempt: opts.finalAttempt,
      now,
    });
    failed += result.failed;
    if (result.failed === 0) reached.push(...group);
  }
  const marked = await markNotified(db, reached, now);
  if (marked < reached.length)
    logger.info('Findings changed while they were being notified', {
      metadata: { projectId, read: reached.length, marked },
    });
  if (failed > 0) throw new FindingDeliveryIncomplete(failed);
  return {
    status: 'done',
    malicious: malicious.length,
    vulnerable: vulnerable.length,
    waiting,
  };
}

/**
 * Adds a job for the projects that have a finding matching the predicate (opened since the boundary), malicious and
 * oldest first, at most FINDING_SWEEP_PROJECTS. A project whose team is inactive or has no OWNER / ADMIN is skipped
 * (nobody to tell: it would add a job that does nothing every time); a deleted project is not, so that its rows get
 * marked. The deduplication id makes a project that already has a pending job one job. Returns how many were added.
 */
export async function sweepFindings(
  db: PrismaClient,
  queue?: NotifyQueue,
  now: Date = new Date()
): Promise<number> {
  const config = findingNotifyConfig();
  if (!config.enabled) return 0;
  const projects = await db.$queryRaw<Array<{ projectId: string }>>`
    SELECT f."projectId"
    FROM project_findings f
    JOIN supply_chain_projects p ON p.id = f."projectId"
    JOIN teams t ON t.id = p."teamId"
    WHERE f."openedAt" >= ${config.since.toISOString()}::timestamp AND ${findingNeedsNotice(now)}
      AND (p."deletedAt" IS NOT NULL OR (t."isActive" AND t."deletedAt" IS NULL AND EXISTS (
        SELECT 1 FROM team_members m JOIN users u ON u.id = m."userId" AND u."deletedAt" IS NULL
        WHERE m."teamId" = p."teamId" AND m."leftAt" IS NULL AND m.role IN ('OWNER', 'ADMIN'))))
    GROUP BY f."projectId"
    ORDER BY bool_or(f."isMalicious") DESC, min(f."openedAt") ASC
    LIMIT ${FINDING_SWEEP_PROJECTS}`;
  const target = queue ?? currentNotifyQueue();
  let added = 0;
  for (const { projectId } of projects) {
    try {
      await addFindingJob(projectId, target);
      added += 1;
    } catch (error) {
      recordFindingNotification('queue', 'failed');
      logger.warn('Sweep could not queue a finding notification', {
        metadata: { projectId, error: (error as Error).message },
      });
      break; // Redis is down: the next sweep tries again
    }
  }
  return added;
}

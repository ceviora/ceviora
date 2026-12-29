/**
 * PTL-2' (ADR-0023): the delivery of a suspicious-submission notification, run by the `supply-chain-notify` worker.
 *
 * The audit row written by `recordSuspiciousSubmission` is the job's input and its state:
 * - `deliveredTargets`: the `userId:channel` reached, recorded one by one right after each send. An attempt sends only
 *   the rest, and a job that runs again after it finished (a duplicate, the sweep) sends nothing. The guarantee is
 *   at-least-once: a process that dies between a send and its record sends that one target again.
 * - `delivered`: true once every wanted target was reached (or there is nobody left to tell). The suppression of the
 *   next detections and the summary of suppressed ones read it.
 * - `deliveryFailed` / `failedTargets`: written when the job is out of attempts (it then stays in the queue as the
 *   DLQ), including when the last attempt never reached this code (stalled, database down): the worker's `failed`
 *   event and the sweep write `*:internal`. The next detection of the same key retries those targets (everyone for
 *   `*:internal`), as before the queue existed. A row older than the sweep horizon is closed the same way with
 *   `expired: true`. A later delivered notification of the same key marks the failed rows `superseded`.
 *
 * It is a mandatory notification (not subject to the user's notification settings): e-mail to the verified OWNER /
 * ADMIN of the team, the in-app notification to every one of them; pull-request refs and unverified addresses get the
 * in-app notification only. In-app means a `user_notifications` row per recipient (PTL-8': it is there when the person
 * comes online later, and is what the bell reads); a target counts as reached when that row is saved. The Socket.IO
 * event after it carries only the row's id as a hint to read again and is best effort.
 */
import { z } from 'zod';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { EmailService } from '@/app/lib/services/email';
import {
  saveUserNotification,
  SUSPICIOUS_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';
import { enqueueExternalNotifications } from '@/app/lib/notifications/external-outbox';
import { emitToUserAnyProcess } from './in-app-emitter';
import {
  recordNotificationDelivered,
  recordNotificationFailure,
} from './metrics';
import {
  addNotifyJob,
  currentNotifyQueue,
  NOTIFY_JOB_DELIVER,
  type NotifyQueue,
} from './notify-queue';
import { textToMailHtml } from '@/app/lib/text/html-escape';
import {
  describeSuspicious,
  INTERNAL_FAILURE,
  recipients,
  SUSPICIOUS_ACTION,
  type SuspiciousEvent,
} from './suspicious';

/** A row that was not delivered this long after it was written is picked up by the sweep (the request adds the job itself). */
export const SWEEP_GRACE_MS = 60 * 1000;
/**
 * The sweep queues rows back this far. A row still undelivered after it is closed as `expired` (counted, alerted): an
 * alert that old is not worth sending late without a person deciding.
 */
export const SWEEP_HORIZON_MS = 24 * 60 * 60 * 1000;
export const SWEEP_BATCH = 200;

/** What the delivery reads from the row; a row that does not fit is closed as failed instead of retried for ever. */
const detailsSchema = z.object({
  projectId: z.string().min(1),
  ref: z.string().optional(),
  kind: z.enum(['components-dropped', 'new-ref']),
  scope: z.enum(['default', 'pull-request']),
  previousCount: z.number().nullable().optional(),
  basis: z.enum(['window', 'anchor']).nullable().optional(),
  missingCount: z.number().nullable().optional(),
  anchorAt: z.string().datetime().nullable().optional(),
  currentCount: z.number().optional(),
  tokenId: z.string().optional(),
  notify: z.literal(true),
  delivered: z.boolean().optional(),
  superseded: z.boolean().optional(),
  deliveredTargets: z.array(z.string()).optional(),
  suppressedCount: z.number().optional(),
  suppressedRefs: z.array(z.string()).optional(),
  retryTargets: z.array(z.string()).nullable().optional(),
});

export type DeliveryOutcome = 'delivered' | 'already-delivered' | 'skipped';

/** Raised when a target was not reached: BullMQ retries the job (or keeps it as failed after the last attempt). */
export class DeliveryIncomplete extends Error {
  constructor(public readonly failedTargets: string[]) {
    super(
      `suspicious notification not delivered to ${failedTargets.length} target(s)`
    );
    this.name = 'DeliveryIncomplete';
  }
}

async function patchDetails(
  db: PrismaClient,
  auditId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const json = JSON.stringify(patch);
  await db.$executeRaw`UPDATE audit_logs SET details = details || ${json}::jsonb WHERE id = ${auditId}`;
}

/** The success patch is the one that stops the retries: try it a few times on its own before the job is retried. */
async function patchWithRetry(
  db: PrismaClient,
  auditId: string,
  patch: Record<string, unknown>
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await patchDetails(db, auditId, patch);
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}

/** Records one reached target on the row (atomically, so concurrent attempts cannot overwrite each other). */
async function recordReached(
  db: PrismaClient,
  auditId: string,
  target: string
): Promise<void> {
  await db.$executeRaw`UPDATE audit_logs SET details = jsonb_set(details, '{deliveredTargets}', COALESCE(details->'deliveredTargets', '[]'::jsonb) || to_jsonb(${target}::text)) WHERE id = ${auditId}`;
}

/**
 * Closes a row that will not be delivered by its job: `deliveryFailed` with every target to retry (`*:internal`), so the
 * next detection of the key sends again. Idempotent: it changes a row only while it is neither delivered nor failed.
 * Returns whether this call changed it.
 */
export async function markGivenUp(
  db: PrismaClient,
  auditId: string,
  extra: Record<string, unknown> = {}
): Promise<boolean> {
  const patch = JSON.stringify({
    deliveryFailed: true,
    failedTargets: [INTERNAL_FAILURE],
    ...extra,
  });
  const changed = await db.$executeRaw`
    UPDATE audit_logs SET details = details || ${patch}::jsonb
    WHERE id = ${auditId} AND action = ${SUSPICIOUS_ACTION}
      AND COALESCE(details->>'delivered', 'false') <> 'true'
      AND COALESCE(details->>'deliveryFailed', 'false') <> 'true'`;
  return changed > 0;
}

/** A notification of the key reached the team: the earlier failed ones of the key no longer need a retry or an alert. */
async function supersedePrevious(
  db: PrismaClient,
  auditId: string,
  projectId: string,
  kind: string,
  scope: string,
  createdAt: Date
): Promise<void> {
  const since = new Date(createdAt.getTime() - SWEEP_HORIZON_MS);
  await db.$executeRaw`
    UPDATE audit_logs SET details = details || '{"superseded": true}'::jsonb
    WHERE action = ${SUSPICIOUS_ACTION} AND "resourceId" = ${projectId} AND id <> ${auditId}
      AND details->>'kind' = ${kind} AND details->>'scope' = ${scope}
      AND details->>'deliveryFailed' = 'true'
      AND COALESCE(details->>'superseded', 'false') <> 'true'
      AND "createdAt" < ${createdAt} AND "createdAt" >= ${since}`;
}

/**
 * One attempt. `finalAttempt` is true on the last attempt BullMQ will make: only then is the failure written as
 * `deliveryFailed`, so a notification that is still being retried keeps its claim (nobody else sends it meanwhile).
 */
export async function deliverSuspicious(
  db: PrismaClient,
  auditId: string,
  opts: { finalAttempt: boolean }
): Promise<DeliveryOutcome> {
  // The job data is only an id: what to send, to whom and in which state comes from the row
  const row = await db.auditLog.findUnique({ where: { id: auditId } });
  if (!row || row.action !== SUSPICIOUS_ACTION) {
    logger.warn('Suspicious notification job names no such audit row', {
      metadata: { auditId },
    });
    return 'skipped';
  }
  const raw = (row.details ?? {}) as { notify?: unknown };
  if (raw.notify !== true) return 'skipped';
  const parsed = detailsSchema.safeParse(row.details);
  if (!parsed.success) {
    // A row this code cannot read will not become readable by retrying: close it so the next detection tells the team
    recordNotificationFailure('internal');
    logger.error('Suspicious notification row is malformed', {
      metadata: { auditId, issues: parsed.error.issues.length },
    });
    await markGivenUp(db, auditId).catch(() => undefined);
    return 'skipped';
  }
  const d = parsed.data;
  if (d.delivered === true) return 'already-delivered';
  // A later notification of the key reached the team: a late job (a DLQ replay) must not send this one again
  if (d.superseded === true) return 'already-delivered';

  try {
    const target = await recipients(db, d.projectId);
    if (!target || target.users.length === 0) {
      recordNotificationFailure('internal');
      logger.warn('Suspicious submission has nobody to notify', {
        metadata: { projectId: d.projectId, auditId },
      });
      await patchWithRetry(db, auditId, {
        delivered: true,
        deliveredAt: new Date().toISOString(),
        nobodyToNotify: true,
      });
      return 'delivered';
    }
    const token = d.tokenId
      ? await db.projectToken.findUnique({
          where: { id: d.tokenId },
          select: { name: true, prefix: true },
        })
      : null;
    const event: SuspiciousEvent = {
      auditId,
      projectId: d.projectId,
      ref: d.ref ?? '',
      kind: d.kind,
      scope: d.scope,
      previousCount: d.previousCount ?? null,
      basis: d.basis ?? null,
      missingCount: d.missingCount ?? null,
      anchorAt: d.anchorAt ? new Date(d.anchorAt) : null,
      currentCount: d.currentCount ?? 0,
      tokenId: d.tokenId ?? '',
      tokenName: token?.name ?? '',
      tokenPrefix: token?.prefix ?? '',
      notify: true,
      retryTargets: d.retryTargets ?? null,
      suppressedCount: d.suppressedCount ?? 0,
      suppressedRefs: d.suppressedRefs ?? [],
    };
    const message = describeSuspicious(event, target.name);
    const html = textToMailHtml(message.text);

    const reached = new Set(d.deliveredTargets ?? []);
    const failed = new Set<string>();
    const wanted = (userId: string, channel: string) =>
      !reached.has(`${userId}:${channel}`) &&
      (event.retryTargets === null ||
        event.retryTargets.includes(`${userId}:${channel}`));
    const ok = async (channel: 'email' | 'in_app', userId: string) => {
      const key = `${userId}:${channel}`;
      reached.add(key);
      recordNotificationDelivered(channel);
      // Not recorded = sent again by the next attempt (at-least-once): log it, do not fail the attempt for it
      await recordReached(db, auditId, key).catch(error =>
        logger.error(
          'Could not record a delivered target; it may be sent again',
          { metadata: { auditId, userId, channel } },
          error as Error
        )
      );
    };
    const fail = (
      channel: 'email' | 'in_app',
      userId: string,
      error: Error
    ) => {
      failed.add(`${userId}:${channel}`);
      recordNotificationFailure(channel);
      logger.error(
        `Suspicious submission ${channel} notification failed`,
        {
          metadata: {
            projectId: event.projectId,
            userId,
            auditId,
            finalAttempt: opts.finalAttempt,
          },
        },
        error
      );
    };

    const stored: Array<{ userId: string; id: string }> = [];
    for (const user of target.users) {
      if (
        event.scope !== 'pull-request' &&
        user.emailVerified &&
        wanted(user.id, 'email')
      ) {
        try {
          const sent = await EmailService.sendEmail({
            to: user.email,
            subject: message.subject,
            html,
            text: message.text,
          });
          if (!sent.success) throw new Error(sent.error ?? 'email not sent');
        } catch (error) {
          fail('email', user.id, error as Error);
        }
        if (!failed.has(`${user.id}:email`)) await ok('email', user.id);
      }
      if (!wanted(user.id, 'in_app')) continue;
      let savedId: string | null = null;
      try {
        // The row is the notification; the socket event below only tells an open browser to read it again
        savedId = (
          await saveUserNotification(db, user.id, {
            type: SUSPICIOUS_NOTIFICATION_TYPE,
            severity: 'HIGH',
            title: message.subject,
            body: message.inAppText,
            link: message.path,
            metadata: { projectId: event.projectId, auditId: event.auditId },
            dedupeKey: event.auditId,
          })
        ).id;
      } catch (error) {
        fail('in_app', user.id, error as Error);
      }
      if (savedId !== null) {
        await ok('in_app', user.id);
        stored.push({ userId: user.id, id: savedId });
      }
    }

    // Slack and webhook (ADR-0031 section 4): after the required sends, before the completion mark. It only adds
    // outbox rows (one per destination, the same rows on a second run) and never waits for the queue or throws
    await enqueueExternalNotifications(db, {
      teamId: target.teamId,
      incidentKey: `suspicious-${event.auditId}`,
      type: SUSPICIOUS_NOTIFICATION_TYPE,
      severity: 'HIGH',
      title: message.subject,
      text: message.inAppText,
      path: message.path,
      data: { projectId: event.projectId, auditId: event.auditId },
    });

    // Best effort, after every save (a slow or down Redis must not hold the saves up, one wait for all): an offline
    // user, or a browser the event did not reach, finds the row in the bell later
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
            auditId,
            userId: stored[i]!.userId,
            error: (result.reason as Error).message,
          },
        });
    });

    if (failed.size === 0) {
      await patchWithRetry(db, auditId, {
        delivered: true,
        deliveredAt: new Date().toISOString(),
        deliveryFailed: false,
        failedTargets: [],
      });
      await supersedePrevious(
        db,
        auditId,
        d.projectId,
        d.kind,
        d.scope,
        row.createdAt
      ).catch(error =>
        logger.warn('Could not mark earlier failed notifications superseded', {
          metadata: { auditId, error: (error as Error).message },
        })
      );
      return 'delivered';
    }
    if (opts.finalAttempt)
      await patchDetails(db, auditId, {
        deliveryFailed: true,
        failedTargets: [...failed],
      }).catch(error => {
        // The job is failing for good either way: the `failed` event of the worker writes `*:internal` instead
        recordNotificationFailure('internal');
        logger.error(
          'Could not record the failed targets',
          { metadata: { auditId } },
          error as Error
        );
      });
    throw new DeliveryIncomplete([...failed]);
  } catch (error) {
    if (error instanceof DeliveryIncomplete) throw error;
    // Not a target's failure: the database, the recipient lookup. The next detection retries everyone
    recordNotificationFailure('internal');
    logger.error(
      'Suspicious submission notification failed',
      { metadata: { projectId: d.projectId, auditId } },
      error as Error
    );
    if (opts.finalAttempt)
      await markGivenUp(db, auditId).catch(e =>
        logger.error(
          'Could not record the failed delivery',
          { metadata: { auditId } },
          e as Error
        )
      );
    throw error;
  }
}

/**
 * The worker's `failed` event: a job that is out of attempts (or stalled for good) may not have passed through
 * `deliverSuspicious` on its last attempt (the database was down, the process was killed). Whatever the cause, the row
 * must not stay "undelivered" with a failed job that the sweep can no longer add again. Idempotent.
 */
export async function handleNotifyJobFailed(
  db: PrismaClient,
  job:
    | {
        name: string;
        data?: { auditId?: unknown };
        attemptsMade: number;
        opts?: { attempts?: number };
      }
    | undefined,
  error: Error
): Promise<void> {
  if (!job || job.name !== NOTIFY_JOB_DELIVER) return;
  const auditId = job.data?.auditId;
  if (typeof auditId !== 'string' || auditId.length === 0) return;
  const outOfAttempts = job.attemptsMade >= (job.opts?.attempts ?? 1);
  if (!outOfAttempts && !/stalled/i.test(error.message)) return;
  if (await markGivenUp(db, auditId)) {
    recordNotificationFailure('internal');
    logger.error(
      'Suspicious notification job failed for good before it was recorded',
      { metadata: { auditId, reason: error.message.slice(0, 200) } }
    );
  }
}

const UNDELIVERED_AND = [
  { details: { path: ['notify'], equals: true } },
  { details: { path: ['delivered'], equals: false } },
  { details: { path: ['deliveryFailed'], equals: false } },
];

/**
 * Adds a job for every notification that is still undelivered, was not given up on, and is older than the grace: the
 * request could not reach Redis, the web process exited before it added the job, or the queue was off. The `jobId`
 * is the row's id, so a row that already has a job is not queued twice; a row whose job FAILED is closed (`failed`
 * jobs are not added again). Rows older than the horizon are closed as `expired`. Returns how many jobs were added.
 */
export async function sweepUndelivered(
  db: PrismaClient,
  queue?: NotifyQueue,
  now: Date = new Date()
): Promise<number> {
  const action = SUSPICIOUS_ACTION;
  const AND = UNDELIVERED_AND;
  const horizon = new Date(now.getTime() - SWEEP_HORIZON_MS);
  const expiredRows = await db.auditLog.findMany({
    where: { action, createdAt: { lt: horizon }, AND },
    orderBy: { createdAt: 'asc' },
    take: SWEEP_BATCH,
    select: { id: true, resourceId: true },
  });
  for (const { id, resourceId } of expiredRows) {
    if (await markGivenUp(db, id, { expired: true })) {
      recordNotificationFailure('expired');
      logger.error(
        'Suspicious notification expired undelivered: the team was never told',
        { metadata: { auditId: id, projectId: resourceId } }
      );
    }
  }

  const rows = await db.auditLog.findMany({
    where: {
      action,
      createdAt: {
        gte: horizon,
        lte: new Date(now.getTime() - SWEEP_GRACE_MS),
      },
      AND,
    },
    orderBy: { createdAt: 'asc' },
    take: SWEEP_BATCH,
    select: { id: true },
  });
  const target = queue ?? currentNotifyQueue();
  let added = 0;
  for (const { id } of rows) {
    try {
      const existing = target.getJob ? await target.getJob(id) : undefined;
      if (existing) {
        if (await existing.isFailed()) {
          if (await markGivenUp(db, id)) {
            recordNotificationFailure('internal');
            logger.error(
              'Suspicious notification job had failed without the row being closed',
              { metadata: { auditId: id } }
            );
          }
        }
        continue;
      }
      await addNotifyJob(id, target);
      added += 1;
    } catch (error) {
      logger.warn('Sweep could not queue a suspicious notification', {
        metadata: { auditId: id, error: (error as Error).message },
      });
      break; // Redis is down: the next sweep tries again
    }
  }
  if (rows.length > 0 || expiredRows.length > 0)
    logger.info('Sweep of undelivered suspicious notifications', {
      metadata: {
        found: rows.length,
        queued: added,
        expired: expiredRows.length,
      },
    });
  return added;
}

/**
 * The last milestone of ADR-0026 section 8: the first time a team with a GitHub App installation sees its inbox. One
 * `github.inbox.first_view` row per team; the details are ids and counts (no login, no repository name).
 *
 * Exactly one row also for concurrent first views: the check and the insert run under an advisory lock of the team
 * (a lookup alone would let two requests both find nothing). A team whose installation is older than the short audit retention is not recorded (see below). The common path after the first view is two indexed
 * lookups and no transaction. A failure is logged and never reaches the caller: the inbox must not fail for a metric.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { auditLogRetentionDays } from '@/app/lib/audit/retention';
import { GITHUB_AUDIT_ACTIONS } from './audit-actions';

type MilestoneCounts = { malicious: number; vulnerable: number };

export const INBOX_MILESTONE_LOCK_NAMESPACE = 0x6768696d; // 'ghim'

export async function recordInboxFirstView(
  db: PrismaClient,
  input: {
    userId: string;
    teamId: string;
    /**
     * The inbox's totals for the whole team (not the page's rows, not one project). A function is called only when the
     * row is about to be written (a request narrowed to one project passes the team's count this way).
     */
    counts: MilestoneCounts | (() => Promise<MilestoneCounts>);
    /** Injected for tests. */
    now?: Date;
  }
): Promise<void> {
  try {
    const { teamId } = input;
    const installation = await db.githubInstallation.findFirst({
      where: { teamId, removedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { githubInstallationId: true, createdAt: true },
    });
    if (!installation) return;
    // The milestone row is short-lived (the audit retention, app/lib/audit/retention.ts). Once the installation is
    // older than that, a missing row may only be a deleted one: it is not recorded again as if it were the first view
    const now = input.now ?? new Date();
    const days = auditLogRetentionDays();
    if (
      installation.createdAt.getTime() <
      now.getTime() - days * 24 * 60 * 60 * 1000
    )
      return;
    const seenWhere = {
      action: GITHUB_AUDIT_ACTIONS.inboxFirstView,
      resource: 'team',
      resourceId: teamId,
    };
    if (await db.auditLog.findFirst({ where: seenWhere, select: { id: true } }))
      return;
    const counts =
      typeof input.counts === 'function' ? await input.counts() : input.counts;
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INBOX_MILESTONE_LOCK_NAMESPACE}::int, hashtext(${teamId}))`;
      if (
        await tx.auditLog.findFirst({ where: seenWhere, select: { id: true } })
      )
        return;
      await tx.auditLog.create({
        data: {
          userId: input.userId,
          ...seenWhere,
          details: {
            teamId,
            githubInstallationId: installation.githubInstallationId.toString(),
            findingsMalicious: counts.malicious,
            findingsVulnerable: counts.vulnerable,
          },
        },
      });
    });
  } catch (error) {
    logger.warn('Recording the first inbox view failed', {
      teamId: input.teamId,
      userId: input.userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What a soft-deleted project left of the dependency checks, 30 days after the deletion of the project or of its team
 * (ADR-0023 section 5, "Retention"; ADR-0028 for the workflow findings). It needs no GitHub App: the daily job of the
 * supply-chain retention (`processSupplyChainRetentionJob`) calls it, and so does the App's daily maintenance.
 *
 * Gone: the workflow findings, the lockfile findings (`project_findings`, and `project_finding_periods` by cascade), the
 * vendor hints of the project's repository, and the records of the lockfile matching (the snapshots with their ref
 * heads, and the component sets with their components: they hold the dependency names of the repository). The project
 * row and its tokens stay.
 *
 * A project is due when its own `deletedAt` or its team's `deletedAt` is older than the cutoff. A team that is only
 * inactive (`isActive = false`) is not due.
 *
 * Bounded: a few projects that still have something are taken at a time, each in its own short transaction (which holds
 * the project's advisory lock first, like every writer of the project's findings), until none is left or the time
 * budget is spent (the rest is for the next day). A project that fails is logged and skipped, so one large project
 * cannot hold a lock on every team's rows or stop the others.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { errorCode } from '@/app/lib/monitoring/error-code';
import { logger } from '@/app/lib/monitoring/logger';
import { REMOVED_RETENTION_MS } from '@/app/lib/github-app/sync-status';
import { PROJECT_LOCK_NAMESPACE } from './findings';

/** The purge takes no further project after this long (the rest is for the next day). */
export const PURGE_BUDGET_MS = 10 * 60 * 1000;

/**
 * For one project, the wait for its lock included. Prisma's default of 5 s rolled a project of some 800,000 findings back
 * every day. Nobody writes to the project itself any more, but the retention of the same night takes the locks of several
 * projects in one transaction: while it waits here, a CI check of one it already holds records its findings later (the next
 * check or re-match). The answer of the check does not wait for that.
 */
const PROJECT_TIMEOUT_MS = 5 * 60 * 1000;

/** Deleted projects taken per round of the purge. */
const DELETED_PROJECT_BATCH = 20;

export async function purgeDeletedProjectFindings(
  db: PrismaClient,
  now: () => Date,
  budgetMs = PURGE_BUDGET_MS
) {
  const startedAt = Date.now();
  const cutoff = new Date(now().getTime() - REMOVED_RETENTION_MS);
  const total = {
    workflowFindings: 0,
    projectFindings: 0,
    hints: 0,
    snapshots: 0,
    componentSets: 0,
    projects: 0,
    failed: 0,
  };
  const skip = new Set<string>();
  while (Date.now() - startedAt < budgetMs) {
    const due = await db.supplyChainProject.findMany({
      where: {
        AND: [
          {
            OR: [
              { deletedAt: { not: null, lt: cutoff } },
              { team: { is: { deletedAt: { not: null, lt: cutoff } } } },
            ],
          },
          {
            OR: [
              { workflowFindings: { some: {} } },
              { findings: { some: {} } },
              { snapshots: { some: {} } },
              { sets: { some: {} } },
              { githubRepository: { is: { vendorHints: { some: {} } } } },
            ],
          },
        ],
        id: { notIn: [...skip] },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: DELETED_PROJECT_BATCH,
    });
    if (due.length === 0) break;
    for (const { id } of due) {
      try {
        const [, workflow, lockfile, hints, snapshots, sets] =
          await db.$transaction(
            [
              // The lock of the project's finding writes (findings.ts): a check or a response that is writing waits
              db.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_LOCK_NAMESPACE}::int, hashtext(${id}))`,
              db.workflowFinding.deleteMany({ where: { projectId: id } }),
              db.projectFinding.deleteMany({ where: { projectId: id } }),
              db.githubRepositoryVendorHint.deleteMany({
                where: { repository: { projectId: id } },
              }),
              db.dependencySnapshot.deleteMany({ where: { projectId: id } }),
              db.componentSet.deleteMany({ where: { projectId: id } }),
            ],
            { timeout: PROJECT_TIMEOUT_MS, maxWait: 10_000 }
          );
        total.workflowFindings += workflow.count;
        total.projectFindings += lockfile.count;
        total.hints += hints.count;
        total.snapshots += snapshots.count;
        total.componentSets += sets.count;
        total.projects++;
      } catch (error) {
        total.failed++;
        skip.add(id);
        logger.error('Deleted project purge failed', {
          metadata: { code: errorCode(error) },
        });
      }
      // after each project, not only each round: one may take minutes
      if (Date.now() - startedAt >= budgetMs) return total;
    }
  }
  return total;
}

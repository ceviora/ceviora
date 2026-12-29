/**
 * How many high and critical workflow findings a project already had when it was first checked, or when the rules changed
 * (`baseline`, ADR-0028 section 4). They are not in the inbox, which is about what is new, so the overview needs their
 * number: without it a project with many of them reads "nothing to do". Authorization is the caller's.
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import {
  ELIGIBLE_REPOSITORY_FROM,
  ELIGIBLE_REPOSITORY_WHERE,
  workflowScanFlagEnabled,
} from '@/app/lib/github-app/eligibility';
import { INBOX_SEVERITIES } from './workflow-view';

/** Only the projects whose workflows are being checked are in the map (with 0 too). */
export async function countExistingWorkflowFindings(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  projectIds: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<Map<string, number>> {
  if (projectIds.length === 0 || !workflowScanFlagEnabled(env))
    return new Map();
  const rows = await db.$queryRaw<{ projectId: string; n: number }[]>`
    SELECT p.id AS "projectId", COUNT(w.id)::int AS n
    FROM ${ELIGIBLE_REPOSITORY_FROM}
    LEFT JOIN workflow_findings w ON w."projectId" = p.id AND w."resolvedAt" IS NULL AND w.baseline
      AND w.severity = ANY(${[...INBOX_SEVERITIES]})
    WHERE ${ELIGIBLE_REPOSITORY_WHERE} AND i."workflowScanEnabledAt" IS NOT NULL AND p.id = ANY(${projectIds})
    GROUP BY p.id`;
  return new Map(rows.map(r => [r.projectId, r.n]));
}

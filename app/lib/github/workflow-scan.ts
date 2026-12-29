/**
 * Turning the workflow check of stage 2 on or off for one installation (ADR-0028 sections 3, 4 and 5). Only a team
 * OWNER / ADMIN may; "no such installation" and "not a member" are one outcome (`not-found`), so a caller cannot tell
 * another team's installation from a missing one. Both changes are audited in the same transaction.
 *
 * Turning it off is ONE transaction whose FIRST statement is the UPDATE of the installation row that sets
 * `workflowScanEnabledAt = NULL`. The worker reads that row `FOR SHARE` before it writes a finding or a hint, so it
 * either has already committed (and the deletes below remove what it wrote) or waits for this transaction and then
 * sees the check is off and writes nothing. The order of the statements is the whole point: do not move the deletes
 * before the UPDATE.
 */
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import {
  IdSchema,
  activeRole,
  isManagerRole,
  recordAudit,
  type AuditContext,
} from '@/app/lib/supply-chain/management';
import { workflowScanEnabled } from './config';
import { findManagedInstallation } from './managed-installation';
import {
  WORKFLOW_INPUT_RESET,
  WORKFLOW_SCAN_STATUS,
} from '@/app/lib/github-app/sync-status';

export const SetWorkflowScanSchema = z
  .object({ workflowScan: z.boolean() })
  .strict();

export const WORKFLOW_SCAN_AUDIT = {
  enable: 'github.workflow_scan.enable',
  disable: 'github.workflow_scan.disable',
} as const;

export { WORKFLOW_INPUT_RESET };

/**
 * The workflow columns of a repository whose check is off (turning the installation off, or the team switching the
 * repository off): back to "not checked", with nothing left to skip a later check by or to link lines to.
 */
export const WORKFLOW_COLUMNS_RESET = {
  workflowScanStatus: WORKFLOW_SCAN_STATUS.pending,
  ...WORKFLOW_INPUT_RESET,
  workflowScanVersion: null,
  lastWorkflowScanAt: null,
  lastWorkflowScanSha: null,
  // Its vendor hints are deleted with the rest, so none is left that a lockfile sha could vouch for
  lastHintLockfileSha: null,
  lastWorkflowSeenSha: null,
} as const;

/** Deletes the workflow findings of the repositories' projects and the repositories' vendor hints. */
export async function deleteWorkflowData(
  tx: Prisma.TransactionClient,
  where: Prisma.GithubRepositoryWhereInput
): Promise<void> {
  await tx.workflowFinding.deleteMany({
    where: { project: { githubRepository: { is: where } } },
  });
  await tx.githubRepositoryVendorHint.deleteMany({
    where: { repository: where },
  });
}

export type SetWorkflowScanResult =
  | { ok: true; enabled: boolean; changed: boolean }
  | {
      ok: false;
      reason: 'not-found' | 'forbidden' | 'removed' | 'flag-off';
    };

export async function setWorkflowScan(
  db: PrismaClient,
  userId: string,
  installationId: string,
  enable: boolean,
  audit: AuditContext,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): Promise<SetWorkflowScanResult> {
  return db.$transaction(async tx => {
    const found = await findManagedInstallation(tx, userId, installationId);
    // `=== false`: the codebase builds without strictNullChecks, where a truthiness test does not narrow the union
    if (found.ok === false) return { ok: false, reason: found.reason } as const;
    const { row } = found;

    if (enable) {
      // Turning it on while the check is stopped would promise something nothing does; turning it off stays possible
      if (!workflowScanEnabled(env))
        return { ok: false, reason: 'flag-off' } as const;
      if (row.removedAt) return { ok: false, reason: 'removed' } as const;
      if (row.workflowScanEnabledAt) return unchanged(true);
      await tx.githubInstallation.update({
        where: { id: row.id },
        data: { workflowScanEnabledAt: now },
      });
      // The worker looks at the repositories the team has switched on, as a push would ask it to
      await tx.githubRepository.updateMany({
        where: { installationId: row.id, enabled: true },
        data: { syncRequestedAt: now },
      });
    } else {
      if (!row.workflowScanEnabledAt) return unchanged(false);
      // FIRST: the worker's FOR SHARE read of this row now waits for this transaction, or has finished already
      await tx.githubInstallation.update({
        where: { id: row.id },
        data: { workflowScanEnabledAt: null },
      });
      await deleteWorkflowData(tx, { installationId: row.id });
      await tx.githubRepository.updateMany({
        where: { installationId: row.id },
        data: { ...WORKFLOW_COLUMNS_RESET },
      });
    }
    await recordAudit(
      tx,
      audit,
      enable ? WORKFLOW_SCAN_AUDIT.enable : WORKFLOW_SCAN_AUDIT.disable,
      'github_installation',
      row.id,
      { installationId: row.id, teamId: row.teamId }
    );
    return { ok: true, enabled: enable, changed: true } as const;
  }, TURN_OFF_TRANSACTION);
}

/** Deleting every finding of a large installation takes longer than the default 5 seconds. */
const TURN_OFF_TRANSACTION = { timeout: 15_000, maxWait: 10_000 } as const;

const unchanged = (enabled: boolean) =>
  ({ ok: true, enabled, changed: false }) as const;

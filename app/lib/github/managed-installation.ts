/**
 * The authorization in front of every change to one GitHub installation (ADR-0026 / ADR-0028): the id must be well
 * formed, the row must exist, the caller must be an active member of its team (otherwise the same `not-found`, so a
 * caller cannot tell another team's installation from a missing one), and the member must be OWNER / ADMIN
 * (`forbidden`). What else a change refuses (removed, the flag) stays with that change.
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import {
  IdSchema,
  activeRole,
  isManagerRole,
} from '@/app/lib/supply-chain/management';

export type ManagedInstallation = {
  id: string;
  teamId: string;
  removedAt: Date | null;
  workflowScanEnabledAt: Date | null;
};

export async function findManagedInstallation(
  tx: Prisma.TransactionClient,
  userId: string,
  installationId: string
): Promise<
  | { ok: true; row: ManagedInstallation }
  | { ok: false; reason: 'not-found' | 'forbidden' }
> {
  if (!IdSchema.safeParse(installationId).success)
    return { ok: false, reason: 'not-found' };
  const row = await tx.githubInstallation.findUnique({
    where: { id: installationId },
    select: {
      id: true,
      teamId: true,
      removedAt: true,
      workflowScanEnabledAt: true,
    },
  });
  if (!row) return { ok: false, reason: 'not-found' };
  const role = await activeRole(tx, userId, row.teamId);
  if (!role) return { ok: false, reason: 'not-found' };
  if (!isManagerRole(role)) return { ok: false, reason: 'forbidden' };
  return { ok: true, row };
}

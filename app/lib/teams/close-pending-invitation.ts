import type { Prisma } from '@/lib/generated/prisma/client';
import { prisma } from '@/app/lib/prisma';
import { errorCode } from '@/app/lib/monitoring/error-code';

/**
 * Changes an invitation only while it is still PENDING: the status in the `where` makes an accept, a decline or a
 * cancel that committed since the caller's read win (the update then misses, P2025) instead of being overwritten.
 * Returns false when the invitation was no longer pending; any other error is rethrown.
 */
export async function closePendingInvitation(
  invitationId: string,
  data:
    Prisma.TeamInvitationUpdateInput | Prisma.TeamInvitationUncheckedUpdateInput
): Promise<boolean> {
  try {
    await prisma.teamInvitation.update({
      where: { id: invitationId, status: 'PENDING' },
      data,
    });
    return true;
  } catch (error) {
    if (errorCode(error) === 'P2025') return false;
    throw error;
  }
}

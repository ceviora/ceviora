/**
 * What an answer may say about the pending invitations of a team. One select (never the bearer `token`, which is the
 * secret of the invitation link) and one rule for who sees them: the managers of the team (OWNER / ADMIN) and a
 * SUPER_ADMIN. The invitee's email is not for the other members.
 */
import type { Prisma, TeamMemberRole } from '@/lib/generated/prisma/client';
import { prisma } from '@/app/lib/prisma';
import { isManagerRole } from '@/app/lib/supply-chain/management';

export const PENDING_INVITATION_SELECT = {
  id: true,
  email: true,
  role: true,
  expiresAt: true,
  createdAt: true,
  invitedBy: { select: { id: true, name: true } },
} satisfies Prisma.TeamInvitationSelect;

export type PendingInvitation = Prisma.TeamInvitationGetPayload<{
  select: typeof PENDING_INVITATION_SELECT;
}>;

/** The pending invitations of the team, or undefined (no key in the answer) for someone who does not manage them. */
export async function listPendingInvitationsFor(
  teamId: string,
  viewer: { teamRole?: TeamMemberRole | null; globalRole?: string }
): Promise<PendingInvitation[] | undefined> {
  const manages =
    viewer.globalRole === 'SUPER_ADMIN' ||
    (!!viewer.teamRole && isManagerRole(viewer.teamRole));
  if (!manages) return undefined;
  return prisma.teamInvitation.findMany({
    where: { teamId, status: 'PENDING' },
    select: PENDING_INVITATION_SELECT,
    orderBy: { createdAt: 'desc' },
  });
}

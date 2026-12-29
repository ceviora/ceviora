import type { Prisma, TeamMemberRole } from '@/lib/generated/prisma/client';
import { mayInvite } from '@/app/lib/teams/may-invite';

/** The prisma client or a transaction: the one rule is read inside the acceptance's transaction and outside it. */
type Db = Pick<Prisma.TransactionClient, 'user' | 'teamMember'>;

export interface MayInviteResult {
  allowed: boolean;
  /** The person is an active member of the team (false for a SUPER_ADMIN who acts from outside it) */
  member: boolean;
}

/**
 * Whether `userId` may send (or take care of) an invitation for `role` to the team, by the one rule (`mayInvite`):
 * used when an invitation is created, cancelled, resent, replaced, and when it is accepted, so none of them can
 * disagree. A deleted account may not (an invitation of a deleted inviter is as dead as one of an inviter who left).
 * `globalRole` is the caller's own role when it is known (a request that passed RBAC: the account is live, the read is
 * saved); without it the account is read.
 */
export async function mayStillInvite(
  db: Db,
  who: {
    teamId: string;
    userId: string;
    role: TeamMemberRole;
    globalRole?: string;
  }
): Promise<MayInviteResult> {
  const [user, membership] = await Promise.all([
    who.globalRole === undefined
      ? db.user.findUnique({
          where: { id: who.userId },
          select: { role: true, deletedAt: true },
        })
      : Promise.resolve(null),
    db.teamMember.findFirst({
      where: { teamId: who.teamId, userId: who.userId, leftAt: null },
      select: { role: true },
    }),
  ]);
  const member = !!membership;
  if (user?.deletedAt) return { allowed: false, member };
  const allowed = mayInvite(
    {
      globalRole: who.globalRole ?? user?.role ?? 'USER',
      membershipRole: membership?.role ?? null,
    },
    who.role
  );
  return { allowed, member };
}

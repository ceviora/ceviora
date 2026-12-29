import type { TeamMemberRole } from '@/lib/generated/prisma/browser';

/**
 * Whether someone may send an invitation for `role` to a team: a SUPER_ADMIN (who need not be a member), or an active
 * OWNER / ADMIN of the team, where only an OWNER may invite an OWNER (an ADMIN must not hand out the role above its own).
 * `membershipRole` is the person's role in the team, or null when they are not an active member. Used when an invitation
 * is sent and again when it is accepted, so the two cannot disagree.
 */
export function mayInvite(
  who: { globalRole: string; membershipRole: TeamMemberRole | null },
  role: TeamMemberRole
): boolean {
  if (who.globalRole === 'SUPER_ADMIN') return true;
  if (who.membershipRole !== 'OWNER' && who.membershipRole !== 'ADMIN')
    return false;
  return role !== 'OWNER' || who.membershipRole === 'OWNER';
}

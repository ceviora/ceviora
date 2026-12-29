/**
 * Changing the role of a team member and removing one, decided under one lock per team.
 *
 * "Only an owner handles an owner", "an owner stays" and the caller's own role are all facts that another request can
 * change at the same moment (an owner promotes the member an admin is removing; an owner leaves while another is
 * demoted). So the decision is not made on what the route read before: the team's advisory lock is taken first, then
 * the caller's and the target's membership are read again, and the checks and the update happen in that one
 * transaction. The lock is one fixed point per team (not the owner rows, which would not exist to lock for a team
 * whose target is not an owner yet).
 */
import type { Prisma, TeamMemberRole } from '@/lib/generated/prisma/client';
import { prisma } from '@/app/lib/prisma';
import { isManagerRole } from '@/app/lib/supply-chain/management';

export const TEAM_MEMBERS_LOCK_NAMESPACE = 0x746d656d; // 'tmem'

export type MemberChange =
  { kind: 'role'; role: TeamMemberRole } | { kind: 'remove' };

export interface MemberChangeActor {
  id: string;
  /** The global role of the account (`SUPER_ADMIN` handles every team) */
  role: string;
}

export type MemberChangeResult =
  | {
      status: 'ok';
      /** The role the target had inside the lock, the one to put in the audit log */
      fromRole: TeamMemberRole;
      userId: string;
      selfRemoval: boolean;
      /** The updated membership with its user (id, name, email), for the answer of a role change */
      member?: Prisma.TeamMemberGetPayload<{
        include: { user: { select: { id: true; name: true; email: true } } };
      }>;
    }
  | { status: 'not-found' }
  | { status: 'forbidden'; error: string }
  | { status: 'last-owner'; error: string };

type Refusal = Exclude<MemberChangeResult, { status: 'ok' }>;

const forbidden = (error: string): Refusal => ({ status: 'forbidden', error });

/** What was read inside the lock; the decision is made on this and nothing else. */
export interface MemberChangeFacts {
  actorId: string;
  isSuperAdmin: boolean;
  caller: { role: TeamMemberRole } | null;
  target: { userId: string; role: TeamMemberRole } | null;
}

/**
 * Refuse, or go on (`needsOwnerCount`: the change takes an owner away, so the owners that are left are counted). Going
 * on carries the member it was decided on, so the caller never reads a target the decision did not check.
 */
export type MemberChangeDecision =
  | { refusal: Refusal }
  | {
      needsOwnerCount: boolean;
      selfRemoval: boolean;
      target: NonNullable<MemberChangeFacts['target']>;
    };

const refuse = (error: string): MemberChangeDecision => ({
  refusal: forbidden(error),
});

const managesTeam = (f: MemberChangeFacts): boolean =>
  f.isSuperAdmin || (!!f.caller && isManagerRole(f.caller.role));
const isOwnerOfTeam = (f: MemberChangeFacts): boolean =>
  f.isSuperAdmin || f.caller?.role === 'OWNER';

/** A role change: managers only, and only an owner handles the owner role (from or to). */
export function decideRoleChange(
  f: MemberChangeFacts,
  role: TeamMemberRole
): MemberChangeDecision {
  if (!managesTeam(f)) return refuse('Not authorized to manage team members');
  if (!f.target) return { refusal: { status: 'not-found' } };
  if ((f.target.role === 'OWNER' || role === 'OWNER') && !isOwnerOfTeam(f))
    return refuse('Only owners can manage owner roles');
  return {
    needsOwnerCount: f.target.role === 'OWNER' && role !== 'OWNER',
    selfRemoval: false,
    target: f.target,
  };
}

/** A removal: oneself, or a manager removes anyone; only an owner removes another owner. */
export function decideRemoval(f: MemberChangeFacts): MemberChangeDecision {
  if (!f.target) return { refusal: { status: 'not-found' } };
  const selfRemoval = f.target.userId === f.actorId;
  if (!selfRemoval && !managesTeam(f))
    return refuse('Not authorized to remove this member');
  const isOwner = f.target.role === 'OWNER';
  if (isOwner && !selfRemoval && !isOwnerOfTeam(f))
    return refuse('Only owners can remove other owners');
  return { needsOwnerCount: isOwner, selfRemoval, target: f.target };
}

export function decideMemberChange(
  f: MemberChangeFacts,
  change: MemberChange
): MemberChangeDecision {
  return change.kind === 'role'
    ? decideRoleChange(f, change.role)
    : decideRemoval(f);
}

const LAST_OWNER_ERROR: Record<MemberChange['kind'], string> = {
  remove: 'Cannot remove the last owner',
  role: 'Cannot demote the last owner',
};

type MemberUpdate = Extract<MemberChangeResult, { status: 'ok' }>;

async function applyChange(
  tx: Prisma.TransactionClient,
  memberId: string,
  change: MemberChange,
  base: Omit<MemberUpdate, 'member'>
): Promise<MemberChangeResult> {
  if (change.kind === 'remove') {
    await tx.teamMember.update({
      where: { id: memberId },
      data: { leftAt: new Date() },
    });
    return base;
  }
  const member = await tx.teamMember.update({
    where: { id: memberId },
    data: { role: change.role },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  return { ...base, member };
}

export async function changeTeamMember(
  teamId: string,
  memberId: string,
  actor: MemberChangeActor,
  change: MemberChange,
  db: Pick<typeof prisma, '$transaction'> = prisma
): Promise<MemberChangeResult> {
  return db.$transaction(
    async (tx: Prisma.TransactionClient): Promise<MemberChangeResult> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TEAM_MEMBERS_LOCK_NAMESPACE}::int, hashtext(${teamId}))`;
      const caller = await tx.teamMember.findFirst({
        where: { teamId, userId: actor.id, leftAt: null },
        select: { role: true },
      });
      const target = await tx.teamMember.findFirst({
        where: { id: memberId, teamId, leftAt: null },
        select: { userId: true, role: true },
      });
      const decision = decideMemberChange(
        {
          actorId: actor.id,
          isSuperAdmin: actor.role === 'SUPER_ADMIN',
          caller,
          target,
        },
        change
      );
      if ('refusal' in decision) return decision.refusal;
      if (decision.needsOwnerCount) {
        const owners = await tx.teamMember.count({
          where: { teamId, role: 'OWNER', leftAt: null },
        });
        if (owners <= 1)
          return { status: 'last-owner', error: LAST_OWNER_ERROR[change.kind] };
      }
      return applyChange(tx, memberId, change, {
        status: 'ok',
        fromRole: decision.target.role,
        userId: decision.target.userId,
        selfRemoval: decision.selfRemoval,
      });
    }
  );
}

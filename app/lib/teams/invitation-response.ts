/**
 * The invitee's side of a team invitation: what the mailed link shows, and accepting or declining it.
 *
 * The invitation is a bearer link, so holding the token is not enough: the signed-in account has to be the invited one
 * (its email equals the invited email exactly, the same comparison as the foreign key `team_invitations.email ->
 * users.email`). Every refusal that depends on the invitation (no such token, not for this account, expired, already
 * closed) is one result, `not-found`, so the answer does not say which of them it was and a token is not an oracle for
 * other people's invitations. The only other refusal is `email-unverified`, which is a fact about the caller's own
 * account and is only reached after the invitation is known to be theirs.
 *
 * Accepting is one transaction: the invitation is closed with `status: 'PENDING'` (and not expired) in the update's
 * condition, so a cancel or a decline that commits first makes the update match nothing (the row lock makes the update
 * wait and then re-evaluate the condition), and the membership is created, or restored when the person had left the
 * team (`@@unique([userId, teamId])` keeps their row), in the same transaction. The audit row is written in it too.
 * The raw token is never logged or returned.
 */
import { isLiveTeam } from '@/app/lib/teams/is-live-team';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import type { TeamMemberRole } from '@/lib/generated/prisma/browser';
import { prisma as sharedPrisma } from '@/app/lib/prisma';
import { errorCode } from '@/app/lib/monitoring/error-code';
import { hashInvitationToken } from './invitation-digest';
import { mayStillInvite } from './may-still-invite';

type Db = Pick<PrismaClient, '$transaction'>;

export interface InvitationContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export type InvitationPreview =
  | {
      kind: 'ready';
      teamName: string;
      role: TeamMemberRole;
      expiresAt: Date;
    }
  | { kind: 'email-unverified' }
  | { kind: 'not-found' };

export type InvitationResponse =
  | { kind: 'ok'; teamId: string }
  | { kind: 'email-unverified' }
  | { kind: 'not-found' };

export type InvitationAction = 'accept' | 'decline';

interface Candidate {
  id: string;
  invitedById: string;
  teamId: string;
  role: TeamMemberRole;
  expiresAt: Date;
  teamName: string;
  userEmailVerified: boolean;
}

/** Whether the person who sent the invitation could still send it (`mayStillInvite`), read inside the transaction. */
async function inviterMayStillInvite(
  tx: Prisma.TransactionClient,
  candidate: Candidate
): Promise<boolean> {
  return (
    await mayStillInvite(tx, {
      teamId: candidate.teamId,
      userId: candidate.invitedById,
      role: candidate.role,
    })
  ).allowed;
}

/** The invitation of this token, only when it is for this account, still pending, not expired and of a live team. */
async function findCandidate(
  tx: Prisma.TransactionClient,
  token: string,
  userId: string,
  now: Date
): Promise<Candidate | null> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true, deletedAt: true },
  });
  if (!user || user.deletedAt) return null;
  const invitation = await tx.teamInvitation.findUnique({
    where: { token: hashInvitationToken(token) },
    select: {
      id: true,
      teamId: true,
      invitedById: true,
      email: true,
      role: true,
      status: true,
      expiresAt: true,
      team: { select: { name: true, isActive: true, deletedAt: true } },
    },
  });
  if (!invitation) return null;
  if (invitation.email !== user.email) return null;
  if (invitation.status !== 'PENDING') return null;
  if (invitation.expiresAt <= now) return null;
  if (!isLiveTeam(invitation.team)) return null;
  return {
    id: invitation.id,
    teamId: invitation.teamId,
    invitedById: invitation.invitedById,
    role: invitation.role,
    expiresAt: invitation.expiresAt,
    teamName: invitation.team.name,
    userEmailVerified: user.emailVerified,
  };
}

/**
 * The invitation a request may use. Accepting grants a role, so the person who invited has to still be allowed to
 * grant it (fail-closed: someone who left the team or was demoted since cannot have their pending invitations used).
 * Declining grants nothing, so it does not ask.
 */
async function findUsable(
  tx: Prisma.TransactionClient,
  token: string,
  userId: string,
  now: Date,
  requireInviter: boolean
): Promise<Candidate | null> {
  const candidate = await findCandidate(tx, token, userId, now);
  if (!candidate) return null;
  if (requireInviter && !(await inviterMayStillInvite(tx, candidate)))
    return null;
  return candidate;
}

/** What the page may show: the team and the role, only to the invited account (and only once its email is verified). */
export async function previewInvitation(
  token: string,
  userId: string,
  now: Date = new Date(),
  db: Prisma.TransactionClient = sharedPrisma
): Promise<InvitationPreview> {
  const candidate = await findUsable(db, token, userId, now, true);
  if (!candidate) return { kind: 'not-found' };
  if (!candidate.userEmailVerified) return { kind: 'email-unverified' };
  return {
    kind: 'ready',
    teamName: candidate.teamName,
    role: candidate.role,
    expiresAt: candidate.expiresAt,
  };
}

/**
 * The membership an accepted invitation gives: created; restored through the old row for someone who left (the unique
 * key keeps one row per user and team) with the invited role; or left as it is for an active member (a second invitation
 * for the same address, an add by hand), where the invitation only closes.
 */
async function joinTeam(
  tx: Prisma.TransactionClient,
  candidate: Candidate,
  userId: string,
  now: Date
): Promise<void> {
  const existing = await tx.teamMember.findUnique({
    where: { userId_teamId: { userId, teamId: candidate.teamId } },
    select: { id: true, leftAt: true },
  });
  if (!existing) {
    await tx.teamMember.create({
      data: { teamId: candidate.teamId, userId, role: candidate.role },
    });
  } else if (existing.leftAt) {
    await tx.teamMember.update({
      where: { id: existing.id },
      data: { leftAt: null, role: candidate.role, joinedAt: now },
    });
  }
}

async function respondOnce(
  db: Db,
  action: InvitationAction,
  token: string,
  userId: string,
  context: InvitationContext,
  now: Date
): Promise<InvitationResponse> {
  return db.$transaction(async tx => {
    const candidate = await findUsable(
      tx,
      token,
      userId,
      now,
      action === 'accept'
    );
    if (!candidate) return { kind: 'not-found' };
    if (action === 'accept' && !candidate.userEmailVerified)
      return { kind: 'email-unverified' };

    // The condition is the race guard: a cancel, a decline or another accept that committed first leaves nothing to match
    const closed = await tx.teamInvitation.updateMany({
      where: { id: candidate.id, status: 'PENDING', expiresAt: { gt: now } },
      data:
        action === 'accept'
          ? { status: 'ACCEPTED', acceptedAt: now }
          : { status: 'DECLINED' },
    });
    if (closed.count !== 1) return { kind: 'not-found' };

    if (action === 'accept') await joinTeam(tx, candidate, userId, now);

    await tx.auditLog.create({
      data: {
        userId,
        action:
          action === 'accept' ? 'INVITATION_ACCEPTED' : 'INVITATION_DECLINED',
        resource: 'team',
        resourceId: candidate.teamId,
        // The invitee's email and the token are not written (the audit log is kept longer than the invitation)
        details: { invitationId: candidate.id },
        ipAddress: context.ipAddress ?? null,
        userAgent: context.userAgent ?? null,
      },
    });
    return { kind: 'ok', teamId: candidate.teamId };
  });
}

/**
 * Accepts or declines the invitation of `token` for the signed-in `userId`. One retry when two requests create the
 * same membership at once (unique violation, P2002; two pending invitations of one address accepted together): the
 * failed one rolled back whole, so its invitation is pending again, and the second round finds the member already there,
 * closes the invitation and answers ok.
 */
export async function respondToInvitation(
  action: InvitationAction,
  token: string,
  userId: string,
  context: InvitationContext = {},
  now: Date = new Date(),
  db: Db = sharedPrisma
): Promise<InvitationResponse> {
  try {
    return await respondOnce(db, action, token, userId, context, now);
  } catch (error) {
    if (errorCode(error) !== 'P2002') throw error;
    return respondOnce(db, action, token, userId, context, now);
  }
}

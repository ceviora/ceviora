import { isLiveTeam } from '@/app/lib/teams/is-live-team';
import { logger } from '@/app/lib/monitoring/logger';
import { prisma } from '@/app/lib/prisma';
import { newInvitationToken } from '@/app/lib/teams/invitation-digest';
import { INVITATION_PAGE_PATH } from '@/app/lib/teams/invitation-path';
import { AuditService } from './audit';
import { EmailService } from './email';
import { invitationBaseUrl } from '@/lib/config/app-url';
import { errorCode } from '@/app/lib/monitoring/error-code';
import { mayStillInvite } from '@/app/lib/teams/may-still-invite';
import { closePendingInvitation } from '@/app/lib/teams/close-pending-invitation';
import {
  INVITATION_CREATE_FAILED,
  INVITATION_MAIL_FAILED,
  INVITATION_MAIL_NOT_CONFIGURED,
  INVITATION_NO_ACCOUNT,
  TEAM_NOT_FOUND,
} from '@/app/lib/teams/invite-schema';
import type { TeamMemberRole } from '@/lib/generated/prisma/browser';

/** The invitation was not found, or is of another team than the route's (a 404 for the caller) */
export const INVITATION_NOT_FOUND = 'Invitation not found';
export const INVITATION_FORBIDDEN = 'Insufficient permissions';
export const INVITATION_NOT_PENDING = 'Invitation is no longer pending';
export const INVITATION_CANCEL_NOT_PENDING =
  'Can only cancel pending invitations';
export const INVITATION_RESEND_NOT_PENDING =
  'Can only resend pending invitations';
/** Another pending invitation of the same address in the team: resending this one would leave two live links */
export const INVITATION_DUPLICATE_PENDING =
  'Another invitation is already pending for this email';
/** The same invitation is being resent by another request of this process right now */
export const INVITATION_RESEND_IN_PROGRESS =
  'Invitation is already being resent';
/** An invitation that was resent less than this long ago is not resent again (a 429 with Retry-After) */
export const INVITATION_RESEND_TOO_SOON = 'Invitation was sent a moment ago';
export const RESEND_INTERVAL_MS = 5 * 60_000;
/** An invitation whose `updatedAt` is this close to its `createdAt` has not been resent (the two are written apart) */
const NEVER_RESENT_MS = 2_000;

/** Where an invitation is changed from: the route's team (another team's invitation is not found), the caller's global role and address */
export interface InvitationScope {
  teamId?: string;
  globalRole?: string;
  ipAddress?: string;
}

/** What the audit row says about a person who acts on the team from outside it (a SUPER_ADMIN) */
const actingAs = (member: boolean) =>
  member ? {} : { actingAs: 'SUPER_ADMIN' as const };
/** The address goes in only when there is one (the audit call keeps its short form otherwise) */
const addressArgs = (scope: InvitationScope): [string] | [] =>
  scope.ipAddress ? [scope.ipAddress] : [];

/** Seconds until the invitation may be resent, 0 when it may be now */
function resendWaitSeconds(
  invitation: { createdAt?: unknown; updatedAt?: unknown },
  now: number
): number {
  const { createdAt, updatedAt } = invitation;
  if (!(createdAt instanceof Date) || !(updatedAt instanceof Date)) return 0;
  if (updatedAt.getTime() - createdAt.getTime() <= NEVER_RESENT_MS) return 0;
  const remaining = updatedAt.getTime() + RESEND_INTERVAL_MS - now;
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/** Invitations being resent by this process (a second request for the same one is refused, not run alongside) */
const resending = new Set<string>();

type Failure = { success: false; error: string; retryAfterSeconds?: number };

/**
 * An invitation that is still pending for the address, whose sender can no longer send it (left, was deleted, was
 * demoted, or the role is above theirs now), is closed so that the address can be invited again. Returns whether it was
 * closed; one whose sender still may stays, and so does one that was closed meanwhile (the caller refuses).
 */
async function closeStalePendingFor(
  pending: { id: string; invitedById: string; role: TeamMemberRole },
  teamId: string,
  actor: { id: string; member: boolean; ipAddress?: string | undefined }
): Promise<boolean> {
  const sender = await mayStillInvite(prisma, {
    teamId,
    userId: pending.invitedById,
    role: pending.role,
  });
  if (sender.allowed) return false;
  if (!(await closePendingInvitation(pending.id, { status: 'CANCELLED' })))
    return false;
  await AuditService.logTeamEvent(
    'INVITATION_CANCELLED',
    actor.id,
    teamId,
    { invitationId: pending.id, replaced: true, ...actingAs(actor.member) },
    ...addressArgs(actor)
  );
  return true;
}

/**
 * The first steps of cancelling and of resending, one place: the invitation is read, it must be of the route's team and
 * of a team that is not deleted (with `teamState: 'live'`, also a team that is on), and the person must be allowed to
 * handle an invitation of its role (`mayStillInvite`: the permission is judged before the status). Anything else is
 * not found / forbidden.
 */
async function loadInvitationForAction(
  invitationId: string,
  actorId: string,
  scope: InvitationScope,
  options: { teamState: 'not-deleted' | 'live' }
) {
  const invitation = await prisma.teamInvitation.findUnique({
    where: { id: invitationId },
    include: { team: true },
  });
  if (
    !invitation ||
    (scope.teamId && invitation.teamId !== scope.teamId) ||
    (invitation.team &&
      (options.teamState === 'live'
        ? !isLiveTeam(invitation.team)
        : invitation.team.deletedAt))
  )
    return {
      refusal: { success: false, error: INVITATION_NOT_FOUND } as Failure,
    };
  const may = await mayStillInvite(prisma, {
    teamId: invitation.teamId,
    userId: actorId,
    role: invitation.role,
    ...(scope.globalRole === undefined ? {} : { globalRole: scope.globalRole }),
  });
  if (!may.allowed)
    return {
      refusal: { success: false, error: INVITATION_FORBIDDEN } as Failure,
    };
  return { invitation, may };
}

/** Why a pending invitation is not resent now (a resend a moment ago, another pending invitation of the address), or null */
async function resendRefusal(
  invitation: {
    id: string;
    teamId: string;
    email: string;
    createdAt?: unknown;
    updatedAt?: unknown;
  },
  now: number
): Promise<Failure | null> {
  const wait = resendWaitSeconds(invitation, now);
  if (wait > 0)
    return {
      success: false,
      error: INVITATION_RESEND_TOO_SOON,
      retryAfterSeconds: wait,
    };
  // A newer invitation of the same address would leave two links that both accept
  const other = await prisma.teamInvitation.findFirst({
    where: {
      teamId: invitation.teamId,
      email: invitation.email,
      status: 'PENDING',
      expiresAt: { gte: new Date(now) },
      id: { not: invitation.id },
    },
    select: { id: true },
  });
  return other ? { success: false, error: INVITATION_DUPLICATE_PENDING } : null;
}

/**
 * Whether the inviter may send an invitation for `role`, by the one rule (`mayStillInvite`), and the name for the mail.
 * The account is read once: the name, the role and the deletion.
 */
async function inviterMayInvite(
  teamId: string,
  invitedById: string,
  role: TeamMemberRole,
  inviterGlobalRole: string | undefined
): Promise<{ allowed: boolean; member: boolean; name: string | null }> {
  const row = await prisma.user.findUnique({
    where: { id: invitedById },
    select: { name: true, role: true, deletedAt: true },
  });
  const may = await mayStillInvite(prisma, {
    teamId,
    userId: invitedById,
    role,
    globalRole: inviterGlobalRole ?? row?.role ?? 'USER',
  });
  return {
    allowed: !row?.deletedAt && may.allowed,
    member: may.member,
    name: row?.name ?? null,
  };
}

export interface InvitationOptions {
  role?: TeamMemberRole;
  expiresInDays?: number;
  message?: string;
  /** The inviter's global role when the caller knows it (saves a read); a SUPER_ADMIN need not be a member */
  inviterGlobalRole?: string;
  /** The address of the request, for the audit rows */
  ipAddress?: string;
}

/** No origin for the link: the names of the two variables are logged (never their values) and nothing is sent */
function invitationMailNotConfigured(): { success: false; error: string } {
  logger.error(
    'Invitation e-mail is not configured: set NEXT_PUBLIC_APP_URL or APP_URL to the origin the app is opened at'
  );
  return { success: false, error: INVITATION_MAIL_NOT_CONFIGURED };
}

/**
 * A foreign key violation on the invitee's email (`team_invitations.email` references `users.email`: an address with no
 * account). With the pg adapter the constraint is `team_invitations_email_fkey`; other drivers report the column in
 * `field_name`. A violation on another key (the team, the inviter) is a real error and is not mapped.
 */
function isEmailForeignKey(error: unknown): boolean {
  if (errorCode(error) !== 'P2003') return false;
  const meta = (error as { meta?: unknown }).meta as
    | {
        field_name?: unknown;
        driverAdapterError?: { cause?: { constraint?: { index?: unknown } } };
      }
    | undefined;
  return [
    meta?.field_name,
    meta?.driverAdapterError?.cause?.constraint?.index,
  ].some(value => typeof value === 'string' && value.includes('email'));
}

/**
 * Sends the mail; only a result of `{ success: true }` counts as sent (nothing, an exception and `{ success: false }`
 * are failures). The log holds the ids and the error code, never the address, the token or the message of the error.
 */
async function mailWasSent(
  send: () => Promise<{ success?: boolean } | undefined>,
  ids: { teamId: string; invitationId?: string }
): Promise<boolean> {
  try {
    return (await send())?.success === true;
  } catch (error) {
    logger.error('Invitation e-mail threw', {
      metadata: { ...ids, code: errorCode(error) },
    });
    return false;
  }
}

/** The invitation of a mail that was not sent is removed, so that nothing waits for a link nobody got. */
async function discardInvitation(
  invitationId: string,
  teamId: string
): Promise<void> {
  try {
    await prisma.teamInvitation.deleteMany({
      where: { id: invitationId, status: 'PENDING' },
    });
  } catch (error) {
    logger.error('Removing the invitation of an unsent e-mail failed', {
      metadata: { teamId, invitationId, code: errorCode(error) },
    });
  }
}

/** The team an invitation is created for, or null when it does not exist or is deleted or stopped (no link is sent for it) */
async function liveTeamFor(
  teamId: string
): Promise<{ name: string; slug: string } | null> {
  const team = await prisma.team.findUnique({
    where: { id: teamId },
    select: { name: true, slug: true, isActive: true, deletedAt: true },
  });
  return team && isLiveTeam(team) ? team : null;
}

/**
 * Closes a stale pending invitation to the address, or says why a new one is refused: the address belongs to a current
 * member, or a live pending invitation remains that the inviter may not replace. A pending invitation that
 * `closeStalePendingFor` replaces is CANCELLED and audited here, so this writes and is not a mere check.
 */
async function closeStalePendingOrRefuse(
  teamId: string,
  email: string,
  actor: Parameters<typeof closeStalePendingFor>[2]
): Promise<string | null> {
  const existingUser = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (existingUser) {
    const existingMember = await prisma.teamMember.findFirst({
      where: { teamId, userId: existingUser.id, leftAt: null },
    });
    if (existingMember) return 'User is already a team member';
  }
  const pendingInvitation = await prisma.teamInvitation.findFirst({
    where: { teamId, email, status: 'PENDING', expiresAt: { gte: new Date() } },
  });
  if (!pendingInvitation) return null;
  return (await closeStalePendingFor(pendingInvitation, teamId, actor))
    ? null
    : 'An invitation is already pending for this email';
}

/** The new PENDING row, or INVITATION_NO_ACCOUNT for an address with no account (the email is a foreign key to users.email) */
async function createPendingRow(
  data: Parameters<typeof prisma.teamInvitation.create>[0]['data']
): Promise<{ id: string } | typeof INVITATION_NO_ACCOUNT> {
  try {
    return await prisma.teamInvitation.create({ data });
  } catch (error) {
    if (isEmailForeignKey(error)) return INVITATION_NO_ACCOUNT;
    throw error;
  }
}

/** When an invitation made now expires (7 days unless the caller says otherwise) */
function expiryFrom(days: number | undefined): Date {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + (days || 7));
  return expiresAt;
}

/**
 * Sends the mail of a created invitation and records it. A mail that was not sent removes the row (nothing waits for a
 * link nobody got) and is not audited; the invitee's email is never written to the audit log (it is kept longer than
 * the invitation itself).
 */
async function deliverInvitation(invitation: {
  invitationId: string;
  teamId: string;
  teamName: string;
  email: string;
  invitationUrl: string;
  expiresAt: Date;
  role: TeamMemberRole;
  invitedById: string;
  inviter: { name: string | null; member: boolean };
  message: string | undefined;
  ipAddress: string | undefined;
}): Promise<boolean> {
  const delivered = await mailWasSent(
    () =>
      EmailService.sendTeamInvitation({
        to: invitation.email,
        teamName: invitation.teamName,
        inviterName: invitation.inviter.name || 'A team member',
        invitationUrl: invitation.invitationUrl,
        expiresAt: invitation.expiresAt,
        message: invitation.message,
      }),
    { teamId: invitation.teamId, invitationId: invitation.invitationId }
  );
  if (!delivered) {
    await discardInvitation(invitation.invitationId, invitation.teamId);
    return false;
  }
  await AuditService.logTeamEvent(
    'INVITATION_SENT',
    invitation.invitedById,
    invitation.teamId,
    {
      invitationId: invitation.invitationId,
      role: invitation.role,
      ...actingAs(invitation.inviter.member),
    },
    ...addressArgs({ ipAddress: invitation.ipAddress })
  );
  return true;
}

export class TeamInvitationService {
  /**
   * Create and send team invitation
   */
  static async createInvitation(
    teamId: string,
    email: string,
    invitedById: string,
    options: InvitationOptions = {}
  ): Promise<{
    success: boolean;
    invitationId?: string;
    error?: string;
  }> {
    try {
      const role = options.role || 'MEMBER';
      const team = await liveTeamFor(teamId);
      if (!team) return { success: false, error: TEAM_NOT_FOUND };

      // The same rule as the route and as the acceptance: `mayStillInvite`
      const inviter = await inviterMayInvite(
        teamId,
        invitedById,
        role,
        options.inviterGlobalRole
      );
      if (!inviter.allowed) {
        return {
          success: false,
          error: 'Insufficient permissions to invite members',
        };
      }

      const refused = await closeStalePendingOrRefuse(teamId, email, {
        id: invitedById,
        member: inviter.member,
        ipAddress: options.ipAddress,
      });
      if (refused) return { success: false, error: refused };

      // The link needs an origin that is certainly one: without it nothing is created or sent
      const baseUrl = invitationBaseUrl();
      if (!baseUrl) return invitationMailNotConfigured();

      // The raw token goes into the email only; the database keeps its hash. Everything the mail needs is read before
      // the row is created: between the create and the send there is nothing else to fail
      const { token, stored } = newInvitationToken();
      const expiresAt = expiryFrom(options.expiresInDays);

      const invitation = await createPendingRow({
        teamId,
        email,
        role,
        token: stored,
        expiresAt,
        invitedById,
        status: 'PENDING',
      });
      // An address with no account: a refusal, not an error
      if (invitation === INVITATION_NO_ACCOUNT)
        return { success: false, error: INVITATION_NO_ACCOUNT };

      const delivered = await deliverInvitation({
        invitationId: invitation.id,
        teamId,
        teamName: team.name,
        email,
        invitationUrl: `${baseUrl}${INVITATION_PAGE_PATH}?token=${token}`,
        expiresAt,
        role,
        invitedById,
        inviter,
        message: options.message,
        ipAddress: options.ipAddress,
      });
      if (!delivered) return { success: false, error: INVITATION_MAIL_FAILED };

      return { success: true, invitationId: invitation.id };
    } catch (error) {
      logger.error('Failed to create invitation:', error);
      return { success: false, error: INVITATION_CREATE_FAILED };
    }
  }

  /**
   * Cancel team invitation. An OWNER or ADMIN of the team (or a SUPER_ADMIN) may; an ADMIN may not cancel an invitation to
   * the OWNER role. Every refusal is one of the exported texts, which the route maps to a status.
   */
  static async cancelInvitation(
    invitationId: string,
    cancelledById: string,
    scope: InvitationScope = {}
  ): Promise<{
    success: boolean;
    error?: string;
  }> {
    try {
      // A deleted team is not found; a team that is only off still lets its invitations be cancelled (a resend does not)
      const loaded = await loadInvitationForAction(
        invitationId,
        cancelledById,
        scope,
        { teamState: 'not-deleted' }
      );
      if ('refusal' in loaded) return loaded.refusal;
      const { invitation, may } = loaded;

      if (invitation.status !== 'PENDING') {
        return { success: false, error: INVITATION_CANCEL_NOT_PENDING };
      }

      // An accept or a decline that committed since the read wins: the update then misses instead of turning an accepted
      // invitation into a cancelled one
      if (
        !(await closePendingInvitation(invitationId, { status: 'CANCELLED' }))
      )
        return { success: false, error: INVITATION_CANCEL_NOT_PENDING };

      // Log audit event (a person acting from outside the team is named as such)
      await AuditService.logTeamEvent(
        'INVITATION_CANCELLED',
        cancelledById,
        invitation.teamId,
        { invitationId: invitation.id, ...actingAs(may.member) },
        ...addressArgs(scope)
      );

      return { success: true };
    } catch (error) {
      logger.error('Failed to cancel invitation:', error);
      return { success: false, error: 'Failed to cancel invitation' };
    }
  }

  /**
   * Resend invitation email. Who may: the same people as for cancelling (an invitation to the OWNER role only by an
   * OWNER or a SUPER_ADMIN). The invitation then belongs to the person who resent it (`invitedById`): the acceptance asks
   * whether the inviter may still invite, so an invitation resent by an ADMIN stays valid after the first sender left.
   * Refused: another pending invitation of the address (409), a second resend within five minutes (429, with the
   * seconds to wait), a resend that is already running in this process (409), a team that is off or deleted (not found).
   */
  static async resendInvitation(
    invitationId: string,
    resenderId: string,
    scope: InvitationScope = {}
  ): Promise<{
    success: boolean;
    error?: string;
    retryAfterSeconds?: number;
  }> {
    // per team too: a caller of another team's path cannot hold the lock of this team's invitation
    const lock = `${scope.teamId ?? ''}:${invitationId}`;
    if (resending.has(lock))
      return { success: false, error: INVITATION_RESEND_IN_PROGRESS };
    resending.add(lock);
    try {
      return await TeamInvitationService.resendOnce(
        invitationId,
        resenderId,
        scope
      );
    } finally {
      resending.delete(lock);
    }
  }

  private static async resendOnce(
    invitationId: string,
    resenderId: string,
    scope: InvitationScope
  ): Promise<{
    success: boolean;
    error?: string;
    retryAfterSeconds?: number;
  }> {
    try {
      const loaded = await loadInvitationForAction(
        invitationId,
        resenderId,
        scope,
        { teamState: 'live' }
      );
      if ('refusal' in loaded) return loaded.refusal;
      const { invitation, may } = loaded;

      if (invitation.status !== 'PENDING') {
        return { success: false, error: INVITATION_RESEND_NOT_PENDING };
      }

      const refused = await resendRefusal(invitation, Date.now());
      if (refused) return refused;

      // The link needs an origin that is certainly one: without it the old link keeps working and nothing is sent
      const baseUrl = invitationBaseUrl();
      if (!baseUrl) return invitationMailNotConfigured();

      // Extend expiration
      const newExpiresAt = expiryFrom(undefined);

      // The database holds a hash, so the link of the first email cannot be sent again: a new token replaces it (the old
      // link stops working) and its raw value goes into this email only. The row is changed after the mail was sent: a
      // mail that failed leaves the invitation (and its working link) as it was.
      const { token, stored } = newInvitationToken();
      const inviterName =
        (
          await prisma.user.findUnique({
            where: { id: resenderId },
            select: { name: true },
          })
        )?.name || 'A team member';

      const sent = await mailWasSent(
        () =>
          EmailService.sendTeamInvitation({
            to: invitation.email,
            teamName: invitation.team.name,
            inviterName,
            invitationUrl: `${baseUrl}${INVITATION_PAGE_PATH}?token=${token}`,
            expiresAt: newExpiresAt,
          }),
        { teamId: invitation.teamId, invitationId }
      );
      if (!sent) return { success: false, error: INVITATION_MAIL_FAILED };

      // the mail took a while: the invitation may have been cancelled or declined meanwhile, and a closed one must not
      // get a new token (nor an audit row that says it was sent). The status in the where makes the update miss.
      // The token, the expiry and the sender change in one update: the mail names the resender, so the row does too.
      if (
        !(await closePendingInvitation(invitationId, {
          expiresAt: newExpiresAt,
          token: stored,
          invitedById: resenderId,
        }))
      )
        return { success: false, error: INVITATION_NOT_PENDING };
      await AuditService.logTeamEvent(
        'INVITATION_SENT',
        resenderId,
        invitation.teamId,
        {
          invitationId,
          role: invitation.role,
          resent: true,
          ...actingAs(may.member),
        },
        ...addressArgs(scope)
      );

      return { success: true };
    } catch (error) {
      logger.error('Failed to resend invitation:', error);
      return { success: false, error: 'Failed to resend invitation' };
    }
  }
}

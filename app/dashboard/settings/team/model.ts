import { formatDate as sharedFormatDate } from '@/app/lib/i18n/format';
import type { Locale } from '@/app/lib/i18n/locale';
import type { Messages } from '@/app/lib/i18n/messages';
import {
  INVITATION_MAIL_FAILED,
  INVITATION_MAIL_NOT_CONFIGURED,
  INVITATION_NO_ACCOUNT,
} from '@/app/lib/teams/invite-errors';
import { TEAM_NAME_UNAVAILABLE } from '@/app/lib/teams/team-name-unavailable';
import { isObject } from '../../_shared/http';
import { isManager, type TeamRole } from '../../_shared/team';

export type { TeamRole };

export const ROLES: readonly TeamRole[] = [
  'OWNER',
  'ADMIN',
  'MEMBER',
  'VIEWER',
] as const;

export interface MemberItem {
  /** TeamMember.id (the `[memberId]` of the API), not the user's id */
  id: string;
  userId: string;
  role: TeamRole;
  joinedAt: string | null;
  name: string | null;
  email: string;
}

export interface InvitationItem {
  id: string;
  email: string;
  role: TeamRole;
  expiresAt: string | null;
}

export interface TeamDetail {
  id: string;
  name: string;
  /** The caller's role in the team (undefined for the API when the caller is not a member) */
  role: TeamRole | null;
  members: MemberItem[];
  invitations: InvitationItem[];
}

const isRole = (value: unknown): value is TeamRole =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);
const str = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/** `GET /api/teams/[teamId]` read for what the screen uses; a body of another shape is undefined. */
export function readTeamDetail(body: unknown): TeamDetail | undefined {
  if (!isObject(body) || typeof body.id !== 'string') return undefined;
  if (typeof body.name !== 'string' || !Array.isArray(body.members))
    return undefined;
  const members: MemberItem[] = [];
  for (const raw of body.members) {
    if (!isObject(raw) || !isRole(raw.role)) continue;
    const user = isObject(raw.user) ? raw.user : {};
    if (typeof raw.id !== 'string' || typeof raw.userId !== 'string') continue;
    members.push({
      id: raw.id,
      userId: raw.userId,
      role: raw.role,
      joinedAt: str(raw.joinedAt),
      name: str(user.name),
      email: str(user.email) ?? '',
    });
  }
  const invitations: InvitationItem[] = [];
  if (Array.isArray(body.invitations)) {
    for (const raw of body.invitations) {
      if (!isObject(raw) || typeof raw.id !== 'string' || !isRole(raw.role))
        continue;
      invitations.push({
        id: raw.id,
        email: str(raw.email) ?? '',
        role: raw.role,
        expiresAt: str(raw.expiresAt),
      });
    }
  }
  return {
    id: body.id,
    name: body.name,
    role: isRole(body.userRole) ? body.userRole : null,
    members,
    invitations,
  };
}

/**
 * What the caller's role allows. A display rule only: the API checks the role again on every change.
 * - rename / invite / change roles / remove others: OWNER and ADMIN
 * - touching an OWNER (making one, changing one, removing one), and deleting the team: OWNER only
 * - leaving: any member (for the last owner the API refuses)
 */
export const canRename = (role: TeamRole | null) => isManager(role);
export const canInvite = (role: TeamRole | null) => isManager(role);
export const canDeleteTeam = (role: TeamRole | null) => role === 'OWNER';
/** The roles the caller may give (an ADMIN cannot hand out OWNER) */
export const assignableRoles = (role: TeamRole | null): TeamRole[] =>
  role === 'OWNER' ? [...ROLES] : ROLES.filter(r => r !== 'OWNER');
/** Changing a role, and cancelling or resending an invitation: managers; the OWNER role only by an OWNER */
export const canChangeRole = (viewer: TeamRole | null, target: TeamRole) =>
  isManager(viewer) && (target !== 'OWNER' || viewer === 'OWNER');
export const canRemoveMember = (
  viewer: TeamRole | null,
  target: TeamRole,
  isSelf: boolean
) =>
  isSelf || (isManager(viewer) && (target !== 'OWNER' || viewer === 'OWNER'));

/** The slug the API accepts (`/^[a-z0-9-]+$/`, 2 to 50) */
export const isSlug = (value: string) => /^[a-z0-9-]{2,50}$/.test(value);
export const isEmail = (value: string) =>
  value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

type Errors = Messages['teamSettings']['errors'];

/** The API's refusals (English texts of the routes) and the user-facing text for each */
const KNOWN: Record<string, keyof Errors> = {
  'Cannot demote the last owner': 'lastOwnerDemote',
  'Cannot remove the last owner': 'lastOwnerRemove',
  'Only owners can manage owner roles': 'ownerOnly',
  'Only owners can remove other owners': 'ownerOnly',
  'Only an owner can invite an owner': 'ownerOnly',
  'Only team owner can delete the team': 'ownerOnly',
  'Team slug already exists': 'slugTaken',
  'Invitation was sent a moment ago': 'resendTooSoon',
  'Another invitation is already pending for this email': 'alreadyInvited',
  [TEAM_NAME_UNAVAILABLE]: 'nameUnavailable',
  'User is already a team member': 'alreadyMember',
  'An invitation is already pending for this email': 'alreadyInvited',
  [INVITATION_MAIL_FAILED]: 'inviteMailFailed',
  [INVITATION_MAIL_NOT_CONFIGURED]: 'inviteMailNotConfigured',
  [INVITATION_NO_ACCOUNT]: 'inviteNoAccount',
  'Invalid request data': 'invalid',
};

/** The text for a failed call: the known refusal of the API first, then the status. */
export function describeError(
  failure: { status: number; message?: string | undefined },
  t: Errors
): string {
  // Own keys only: 'constructor' or 'toString' must not find a function on the prototype
  const known =
    failure.message && Object.hasOwn(KNOWN, failure.message)
      ? KNOWN[failure.message]
      : undefined;
  if (known) return t[known];
  switch (failure.status) {
    case 0:
      return t.network;
    case 400:
      return t.invalid;
    case 401:
      return t.unauthorized;
    case 403:
      return t.forbidden;
    case 404:
      return t.notFound;
    case 409:
      return t.conflict;
    case 429:
      return t.tooManyRequests;
    default:
      return t.failed;
  }
}

export const formatDate = (iso: string | null, locale: Locale): string =>
  sharedFormatDate(iso, locale) ?? '';

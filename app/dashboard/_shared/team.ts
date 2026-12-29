/** The role of a user in a team, and who may change things in it. Shared by the screens that show one team. */
import type { TeamMemberRole } from '@/lib/generated/prisma/browser';

export type TeamRole = TeamMemberRole;

/** A display rule only: the API checks the role again on every change. */
export const isManager = (role: TeamRole | null | undefined): boolean =>
  role === 'OWNER' || role === 'ADMIN';

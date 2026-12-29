import { z } from 'zod';

/** The body of POST /api/teams/[teamId]/members (an invitation) */
export const inviteMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']).default('MEMBER'),
  // a personal note in the invitation mail: bounded, and escaped where the mail is written
  message: z.string().max(1000).optional(),
});

// the refusal texts live in a module without zod, because the settings screen reads them too
export {
  INVITATION_MAIL_FAILED,
  INVITATION_MAIL_NOT_CONFIGURED,
  INVITATION_NO_ACCOUNT,
  INVITATION_CREATE_FAILED,
  TEAM_NOT_FOUND,
} from '@/app/lib/teams/invite-errors';

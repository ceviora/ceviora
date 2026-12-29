import { NextRequest } from 'next/server';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { TeamInvitationService } from '@/app/lib/services/team-invitation';
import { invitationActionHandler } from '@/app/lib/teams/invitation-action';
import { INVITE_LIMITS } from '@/app/lib/teams/invite-limits';
import { withUnifiedRateLimit } from '@/app/api/_lib/middleware/unified-rate-limiter';

/**
 * POST /api/teams/[teamId]/invitations/[invitationId]/resend - Send a pending invitation again (a new link; the old one
 * stops working). OWNER / ADMIN of the team (and SUPER_ADMIN); an invitation to the OWNER role only by an OWNER. The
 * invitation is then the resender's own. It shares the mail budget of new invitations (20 an hour per user,
 * INVITE_LIMITS), and one invitation is not resent twice within five minutes (429 with Retry-After, whatever the flag).
 */
export const POST = withUnifiedRateLimit(
  createProtectedHandler(
    invitationActionHandler({
      forbidden: 'Not authorized to resend invitations',
      failure: 'Failed to resend invitation',
      done: 'Invitation sent again',
      run: (invitationId, userId, scope) =>
        TeamInvitationService.resendInvitation(invitationId, userId, scope),
    })
  ),
  INVITE_LIMITS
) as (
  req: NextRequest,
  context: { params: Promise<{ teamId: string; invitationId: string }> }
) => Promise<Response>;

import { NextRequest } from 'next/server';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import { TeamInvitationService } from '@/app/lib/services/team-invitation';
import { invitationActionHandler } from '@/app/lib/teams/invitation-action';
import { withUnifiedRateLimit } from '@/app/api/_lib/middleware/unified-rate-limiter';

/**
 * Cancelling invitations one person may do: 20 an hour, counted per user under one counter of its own (it sends no mail,
 * but it is a write and an answer that tells whether an invitation exists). The limiter acts when UNIFIED_RATE_LIMITING
 * is on.
 */
const CANCEL_LIMITS = {
  customLimits: {
    windowMs: 60 * 60_000,
    maxRequests: { ADMIN: 20, USER: 20, anonymous: 20 },
    message: 'Too many requests',
    priority: 'high' as const,
  },
  keyPath: '/api/teams/:teamId/invitations#cancel',
};

/**
 * DELETE /api/teams/[teamId]/invitations/[invitationId] - Cancel a pending invitation.
 * OWNER / ADMIN of the team (and SUPER_ADMIN); an ADMIN cannot cancel an invitation to the OWNER role. 404 for an
 * invitation of another team.
 */
export const DELETE = withUnifiedRateLimit(
  createProtectedHandler(
    invitationActionHandler({
      forbidden: 'Not authorized to cancel invitations',
      failure: 'Failed to cancel invitation',
      done: 'Invitation cancelled',
      run: (invitationId, userId, scope) =>
        TeamInvitationService.cancelInvitation(invitationId, userId, scope),
    })
  ),
  CANCEL_LIMITS
) as (
  req: NextRequest,
  context: { params: Promise<{ teamId: string; invitationId: string }> }
) => Promise<Response>;

/**
 * The HTTP side of accepting and declining a team invitation (POST /api/teams/invitations/{accept,decline}). The routes
 * authenticate first; this reads the `{ token }` body and maps the result to the one answer set:
 *
 *   200 { teamId }                       done (an accept also for someone who already is an active member)
 *   400                                  the body is not `{ token }`
 *   403 { code: 'EMAIL_NOT_VERIFIED' }   accept only: the caller's own email is not verified (a fact about their account)
 *   404                                  every other refusal: no such token, not this account's, expired, closed
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { authLogger } from '@/app/lib/monitoring/logger';
import type { RequestUser } from '@/app/api/_lib/auth/user-resolution';
import {
  auditContext,
  badRequest,
  json,
  notFound,
  parseBody,
  serverError,
} from '@/app/lib/supply-chain/management-http';
import {
  respondToInvitation,
  type InvitationAction,
} from './invitation-response';

export const invitationTokenBody = z
  .object({ token: z.string().min(1).max(256) })
  .strict();

export async function respondToInvitationRequest(
  action: InvitationAction,
  request: NextRequest,
  user: RequestUser
): Promise<Response> {
  const body = await parseBody(request, invitationTokenBody);
  if (!body) return badRequest();
  try {
    const result = await respondToInvitation(
      action,
      body.token,
      user.id,
      auditContext(request, user)
    );
    if (result.kind === 'ok') return json({ teamId: result.teamId });
    // A refusal leaves one line (who, what, which kind: never the token, the address or the team)
    authLogger.info('Invitation response refused', {
      userId: user.id,
      action,
      result: result.kind,
    });
    if (result.kind === 'email-unverified')
      return json({ error: 'Forbidden', code: 'EMAIL_NOT_VERIFIED' }, 403);
    return notFound();
  } catch (error) {
    // The log gets the error (never the token: it is not part of the message)
    return serverError(`Invitation ${action} failed`, error, user.id);
  }
}

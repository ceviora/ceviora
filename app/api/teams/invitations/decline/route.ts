/**
 * POST /api/teams/invitations/decline  decline the team invitation of the mailed link. Body: { token }. The signed-in account has
 * to be the invited one; every refusal that depends on the invitation is the same 404 (see invitation-http.ts).
 * Cookie sessions only from this origin (proxy.ts), rate limited per user.
 */
import type { NextRequest } from 'next/server';
import {
  authenticate,
  rateLimited,
} from '@/app/lib/supply-chain/management-http';
import { respondToInvitationRequest } from '@/app/lib/teams/invitation-http';

export const dynamic = 'force-dynamic';

export const POST = rateLimited(
  async (request: NextRequest) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    return respondToInvitationRequest('decline', request, auth.user);
  },
  { keyPath: '/api/teams/invitations/decline' }
);

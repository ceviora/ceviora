/**
 * GET /api/supply-chain/projects/[id]/tokens   OWNER / ADMIN: token metadata (never the hash or the secret)
 * POST /api/supply-chain/projects/[id]/tokens  OWNER / ADMIN: issue a token; the plaintext is in this response only
 *
 * The scope is fixed to `check:submit`. The limit of active tokens is checked under a row lock on the project.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  IssueTokenSchema,
  authorizeProject,
  issuanceEnabled,
  issueToken,
  listTokens,
} from '@/app/lib/supply-chain/management';
import {
  auditContext,
  authenticate,
  badRequest,
  issuanceDisabled,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { id } = await params;
  try {
    const found = await authorizeProject(prisma, auth.user.id, id, true);
    if (!found) return notFound();
    return json({ tokens: await listTokens(prisma, found.project) });
  } catch (error) {
    return serverError('Listing project tokens failed', error, auth.user.id);
  }
}

export const POST = rateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    if (!issuanceEnabled()) return issuanceDisabled();
    const { id } = await params;
    try {
      // Authorize before reading the body: a caller who may not manage the project learns nothing from the validation
      const found = await authorizeProject(prisma, auth.user.id, id, true);
      if (!found) return notFound();
      const input = await parseBody(request, IssueTokenSchema);
      if (!input) return badRequest();
      const result = await prisma.$transaction(tx =>
        issueToken(
          tx,
          auth.user.id,
          id,
          input,
          auditContext(request, auth.user),
          new Date()
        )
      );
      if (result.ok === true)
        return json({ token: result.token, secret: result.secret }, 201);
      if (result.reason === 'repo-bound')
        return json(
          {
            error: 'This project is fed by a GitHub repository',
            code: 'PROJECT_BOUND_TO_GITHUB',
          },
          409
        );
      return result.reason === 'limit'
        ? json(
            {
              error: 'Too many active tokens',
              code: 'TOO_MANY_ACTIVE_TOKENS',
            },
            409
          )
        : notFound();
    } catch (error) {
      return serverError('Issuing a project token failed', error, auth.user.id);
    }
  },
  // The counter is keyed by the template: a client that changes the id must not get a counter of its own each time
  { keyPath: '/api/supply-chain/projects/:id/tokens' }
);

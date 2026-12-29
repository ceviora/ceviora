/**
 * GET /api/supply-chain/projects/[id]/workflow  the state of the workflow check and every open finding of a project
 * (an active member of the team; ADR-0028 section 5)
 *
 * A project that does not exist, is deleted, or that the user may not see answers the same 404. While the flag is off
 * the answer is `state: "stopped"` with no finding. Only the rule id, the place and the link are returned (with the
 * rule's title and fix); the file content and secret names are not stored and never appear.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { listProjectWorkflow } from '@/app/lib/github/workflow-findings';
import {
  authenticate,
  json,
  notFound,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = readRateLimited(
  async (request: NextRequest, { params }: Context) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await params;
    try {
      const workflow = await listProjectWorkflow(prisma, auth.user.id, id);
      return workflow ? json({ workflow }) : notFound();
    } catch (error) {
      return serverError(
        'Reading the workflow check of a project failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/supply-chain/projects/[id]/workflow' }
);

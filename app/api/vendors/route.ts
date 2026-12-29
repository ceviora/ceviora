/**
 * GET /api/vendors  the SaaS vendor catalog (shared by every team)
 *
 * User session only. Readable by anyone who is an active member of at least one team; the others get the same 404 as
 * for a missing resource. `sources` (the fetcher's feed URLs) is never returned; `revokePlaybook` only when it passes
 * its schema. Writes are /api/admin/vendors (global SUPER_ADMIN only).
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { listCatalog } from '@/app/lib/vendors/service';
import {
  authenticate,
  json,
  notFound,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  try {
    const vendors = await listCatalog(prisma, auth.user.id);
    return vendors ? json({ vendors }) : notFound();
  } catch (error) {
    return serverError(
      'Listing the vendor catalog failed',
      error,
      auth.user.id
    );
  }
});

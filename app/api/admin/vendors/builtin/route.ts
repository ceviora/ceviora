/**
 * POST /api/admin/vendors/builtin   add the built-in vendors the catalog does not have yet (global SUPER_ADMIN only)
 *
 * Takes no body: what is added is fixed in app/lib/vendors/builtin-catalog.ts. An entry whose slug exists is left as it
 * is, and one that looks registered under another slug is not added. So an operator's edit is never undone, and a second call adds nothing. Every added entry is audited in the same
 * transaction. Nothing is fetched from a vendor: the built-in entries have no `sources`.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { addBuiltinVendors, isSuperAdmin } from '@/app/lib/vendors/service';
import {
  auditContext,
  authenticate,
  forbidden,
  json,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

export const POST = rateLimited(
  async (request: NextRequest) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    if (!isSuperAdmin(auth.user.role)) return forbidden();
    try {
      const added = await prisma.$transaction(tx =>
        addBuiltinVendors(tx, auditContext(request, auth.user))
      );
      return json({ added });
    } catch (error) {
      return serverError(
        'Adding the built-in vendors failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/admin/vendors/builtin' }
);

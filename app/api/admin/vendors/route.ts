/**
 * GET /api/admin/vendors    the whole catalog with the columns an editor needs (global SUPER_ADMIN only)
 * POST /api/admin/vendors   create a catalog entry
 * PATCH /api/admin/vendors  { vendorId, ...fields }: change a catalog entry
 *
 * The catalog is shared by every team, so only the global role SUPER_ADMIN may write it (SEC-3). A team OWNER / ADMIN
 * and a global ADMIN get 403. The Json columns are validated by the strict schemas of app/lib/vendors/schemas.ts.
 * Every write is audited in its transaction.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { isUniqueViolation } from '@/app/lib/supply-chain/management';
import {
  CreateVendorSchema,
  UpdateVendorSchema,
} from '@/app/lib/vendors/api-schemas';
import {
  planBuiltinVendors,
  createVendor,
  isSuperAdmin,
  listCatalogForAdmin,
  updateVendor,
} from '@/app/lib/vendors/service';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

/** A catalog entry is a few lists of short items: larger than the other management bodies, still bounded. */
const MAX_BODY_BYTES = 32 * 1024;
const KEY = { keyPath: '/api/admin/vendors' };

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!isSuperAdmin(auth.user.role)) return forbidden();
  try {
    const [vendors, builtin] = await Promise.all([
      listCatalogForAdmin(prisma),
      planBuiltinVendors(prisma),
    ]);
    const names = (list: typeof builtin.missing) =>
      list.map(v => v.displayName);
    return json({
      vendors,
      builtinMissing: names(builtin.missing),
      builtinSimilar: names(builtin.similar),
    });
  } catch (error) {
    return serverError(
      'Listing the vendor catalog for the editor failed',
      error,
      auth.user.id
    );
  }
});

export const POST = rateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!isSuperAdmin(auth.user.role)) return forbidden();
  const input = await parseBody(request, CreateVendorSchema, MAX_BODY_BYTES);
  if (!input) return badRequest();
  try {
    const vendor = await prisma.$transaction(tx =>
      createVendor(tx, input, auditContext(request, auth.user))
    );
    return json({ vendor }, 201);
  } catch (error) {
    if (isUniqueViolation(error))
      return json({ error: 'Slug already in use', code: 'SLUG_TAKEN' }, 409);
    return serverError('Creating a vendor failed', error, auth.user.id);
  }
}, KEY);

export const PATCH = rateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!isSuperAdmin(auth.user.role)) return forbidden();
  const input = await parseBody(request, UpdateVendorSchema, MAX_BODY_BYTES);
  if (!input) return badRequest();
  try {
    const result = await prisma.$transaction(tx =>
      updateVendor(tx, input, auditContext(request, auth.user))
    );
    if (result === 'not-found') return notFound();
    if (result === 'invalid') return badRequest();
    return json({ vendor: result.vendor });
  } catch (error) {
    return serverError('Updating a vendor failed', error, auth.user.id);
  }
}, KEY);

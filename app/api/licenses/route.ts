/** GET /api/licenses   the open source license list generated at build time (signed-in users only). */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { LICENSES_FILENAME, readLicenses } from '@/app/lib/licenses/file';
import { readRateLimited } from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await requireRequestUser(request);
  if (auth.response) return auth.response;
  const text = await readLicenses();
  if (text === null)
    return NextResponse.json(
      { error: 'Not found' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } }
    );
  return new NextResponse(text, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${LICENSES_FILENAME}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

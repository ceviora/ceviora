/**
 * GET /api/admin/osv-sync  the latest OSV sync runs and how fresh each ecosystem's data is
 *
 * Global ADMIN and SUPER_ADMIN (read only). `ecosystems[].dataSyncedAt` is the `dataSyncedAt` of a verdict (ADR-0023,
 * `latestSuccessByEcosystem`); `stale` uses the same limit as the CI check (`staleAfterMs`). A run's `error` is shown
 * only when it is one of the texts the sync itself writes: any other text may carry a host or a port of the database
 * (CWE-209), so the run says `errorRedacted` instead.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { hasRequiredRole } from '@/app/api/_lib/auth/roles';
import { osvSyncEcosystems } from '@/app/lib/supply-chain/ecosystems';
import {
  publicSyncError,
  staleAfterMs,
  type OsvStatusResponse,
} from '@/app/lib/supply-chain/osv-status';
import { latestSuccessByEcosystem } from '@/app/lib/supply-chain/osv-sync';
import {
  authenticate,
  forbidden,
  json,
  readRateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

const RUN_LIMIT = 20;

export const GET = readRateLimited(async (request: NextRequest) => {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  if (!hasRequiredRole(auth.user.role, ['ADMIN'])) return forbidden();
  try {
    const [runs, seen, synced] = await Promise.all([
      prisma.osvSyncRun.findMany({
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: RUN_LIMIT,
      }),
      prisma.osvSyncRun.groupBy({ by: ['ecosystem'] }),
      latestSuccessByEcosystem(prisma),
    ]);
    const limit = staleAfterMs();
    const now = Date.now();
    const names = new Set<string>([
      ...osvSyncEcosystems(),
      ...seen.map(row => row.ecosystem),
    ]);
    const body: OsvStatusResponse = {
      staleAfterMs: limit,
      ecosystems: [...names].sort().map(ecosystem => {
        const at = synced.get(ecosystem) ?? null;
        return {
          ecosystem,
          dataSyncedAt: at?.toISOString() ?? null,
          stale: at === null || now - at.getTime() > limit,
        };
      }),
      runs: runs.map(run => {
        const { error, redacted } = publicSyncError(run.error);
        return {
          id: run.id,
          ecosystem: run.ecosystem,
          status: run.status,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null,
          advisoryCount: run.advisoryCount,
          skippedCount: run.skippedCount,
          error,
          errorRedacted: redacted,
          rematchedAt: run.rematchedAt?.toISOString() ?? null,
        };
      }),
    };
    return json(body);
  } catch (error) {
    return serverError('Listing the OSV sync runs failed', error, auth.user.id);
  }
});

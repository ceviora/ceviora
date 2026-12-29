/**
 * POST /api/ci/check — the CI dependency check (ADR-0023).
 *
 * Authenticated by a project token only (Authorization: Bearer cvr_...). Cookies and user JWTs are not read here, and
 * the project comes from the token, never from the body. Every authentication failure gets the same 401; the reason is
 * logged on the server.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  apiLockTimeoutMs,
  apiStatementTimeoutMs,
  prisma,
} from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import { getClientIp } from '@/lib/client-ip';
import { TIMED_OUT, readLimitedBody } from '@/app/lib/http/read-limited-body';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import {
  CI_CHECK_RETRY_AFTER_SECONDS,
  tryAcquireCiCheckSlot,
} from '@/app/lib/supply-chain/ci-check-capacity';
import {
  bearerToken,
  checkProjectToken,
  parseProjectToken,
} from '@/app/api/_lib/auth/project-token';
import {
  CheckRequestSchema,
  MAX_BODY_BYTES,
} from '@/app/lib/supply-chain/contract';
import {
  LOCKFILE_ECOSYSTEM,
  type EcosystemKey,
} from '@/app/lib/supply-chain/ecosystems';
import { staleAfterMs } from '@/app/lib/supply-chain/osv-status';
import {
  ciCheckApiLimits,
  RefLimitError,
  EcosystemMismatchError,
  DbTimeoutError,
  runCheck,
} from '@/app/lib/supply-chain/check-service';

import {
  recordCiCheck,
  recordCiCheckEcosystem,
  recordCiCheckRejected,
  type CiCheckResult,
  type CiCheckStatus,
} from '@/app/lib/supply-chain/metrics';

export const dynamic = 'force-dynamic';

const unauthorized = () =>
  NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
const tooManyRequests = () =>
  NextResponse.json(
    { error: 'Too many requests' },
    { status: 429, headers: { 'retry-after': '60' } }
  );

/** This instance is already running as many checks as it may: told at once, never queued (the pool is shared). */
const busy = () =>
  NextResponse.json(
    { error: 'Too many requests' },
    {
      status: 429,
      headers: { 'retry-after': String(CI_CHECK_RETRY_AFTER_SECONDS) },
    }
  );

export async function POST(request: NextRequest) {
  const started = performance.now();
  // What the request ended with; a throw that no branch below handles stays 'error'
  const outcome: Outcome = { result: 'error', status: 'none' };
  try {
    return await handle(request, outcome);
  } finally {
    recordCiCheck(
      outcome.result,
      outcome.status,
      (performance.now() - started) / 1000
    );
    // Per ecosystem only once the request named a valid lockfile: a PyPI check that fails shows apart from npm
    if (outcome.ecosystem)
      recordCiCheckEcosystem(outcome.ecosystem, outcome.result, outcome.status);
  }
}

interface Outcome {
  result: CiCheckResult;
  status: CiCheckStatus;
  /** The ecosystem of the validated request's lockfile kind. */
  ecosystem?: EcosystemKey;
}

async function handle(request: NextRequest, outcome: Outcome) {
  // Only failed authentications count per address: many pipelines share one NAT or proxy address
  const ip = getClientIp(request);
  const limited = () => {
    outcome.result = 'rate_limited';
    return tooManyRequests();
  };
  if (ciRateLimit.blockedAddress(ip)) return limited();
  const reject = (reason: string, tokenPrefix?: string) => {
    outcome.result = 'unauthorized';
    ciRateLimit.recordFailure(ip);
    logger.warn('CI check rejected', { metadata: { reason, tokenPrefix, ip } });
    return unauthorized();
  };

  const presented = bearerToken(request.headers.get('authorization'));
  const parsed = presented ? parseProjectToken(presented) : null;
  if (!presented || !parsed)
    return reject(presented ? 'malformed token' : 'no token');

  const now = new Date();
  const stored = await prisma.projectToken.findUnique({
    where: { prefix: parsed.prefix },
    select: {
      id: true,
      tokenHash: true,
      scopes: true,
      expiresAt: true,
      revokedAt: true,
      project: {
        select: {
          id: true,
          deletedAt: true,
          team: { select: { id: true, isActive: true, deletedAt: true } },
        },
      },
    },
  });
  const check = checkProjectToken(presented, stored, now);
  if (check.ok === false) return reject(check.reason, parsed.prefix);

  if (ciRateLimit.overTokenLimit(check.tokenId)) return limited();

  const raw = await readLimitedBody(request, MAX_BODY_BYTES);
  if (raw === TIMED_OUT) {
    outcome.result = 'timeout';
    return NextResponse.json({ error: 'Request timeout' }, { status: 408 });
  }
  if (raw === null) {
    outcome.result = 'too_large';
    return NextResponse.json(
      { error: 'Request body too large' },
      { status: 413 }
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    outcome.result = 'invalid';
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const validated = CheckRequestSchema.safeParse(body);
  if (!validated.success) {
    outcome.result = 'invalid';
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  outcome.ecosystem = LOCKFILE_ECOSYSTEM[validated.data.lockfileKind];

  // After authentication and validation, before the first write: the checks that run now hold a pooled connection
  const release = tryAcquireCiCheckSlot(
    stored?.project.team.id ?? check.projectId
  );
  if (!release) {
    outcome.result = 'capacity';
    // Refused before any work: it must not use up the token's allowance of checks, or a retry would be refused again
    ciRateLimit.refundToken(check.tokenId);
    recordCiCheckRejected('concurrency');
    logger.warn('CI check refused: too many checks in progress', {
      metadata: { projectId: check.projectId, tokenId: check.tokenId },
    });
    return busy();
  }
  try {
    // Best effort: a failed lastUsedAt update must not fail the check
    void prisma.projectToken
      .update({ where: { id: check.tokenId }, data: { lastUsedAt: now } })
      .catch(() => undefined);

    try {
      const response = await runCheck(
        prisma,
        {
          projectId: check.projectId,
          tokenId: check.tokenId,
          ipAddress: ip,
          now,
          staleAfterMs: staleAfterMs(),
          // Narrowed from what the API client really runs with, never widened (ADR-0023 section 7)
          ...ciCheckApiLimits(apiStatementTimeoutMs(), apiLockTimeoutMs()),
        },
        validated.data
      );
      outcome.result = 'ok';
      outcome.status = response.status;
      logger.info('CI check', {
        metadata: {
          projectId: check.projectId,
          tokenId: check.tokenId,
          ip,
          ref: validated.data.ref,
          lockfileKind: validated.data.lockfileKind,
          components: validated.data.components.length,
          status: response.status,
          malicious: response.malicious,
        },
      });
      return NextResponse.json(response, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      if (error instanceof RefLimitError) {
        outcome.result = 'ref_limit';
        return NextResponse.json(
          { error: 'Too many refs for this project' },
          { status: 422 }
        );
      }
      if (error instanceof EcosystemMismatchError) {
        outcome.result = 'ecosystem_mismatch';
        return NextResponse.json(
          {
            error:
              'This ref already has a lockfile of another ecosystem: use another project or ref for it',
          },
          { status: 422 }
        );
      }
      if (error instanceof DbTimeoutError) {
        outcome.result = 'error';
        logger.error(
          'CI check timed out in the database',
          { metadata: { projectId: check.projectId } },
          error
        );
        return NextResponse.json(
          { error: 'Check timed out' },
          { status: 503, headers: { 'retry-after': '30' } }
        );
      }
      logger.error(
        'CI check failed',
        { metadata: { projectId: check.projectId } },
        error as Error
      );
      // The CLI treats any non-2xx as "could not be checked" and fails closed
      return NextResponse.json({ error: 'Check failed' }, { status: 500 });
    }
  } finally {
    release();
  }
}

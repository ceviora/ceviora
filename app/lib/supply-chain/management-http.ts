/** HTTP helpers shared by the supply-chain management routes (/api/supply-chain/projects/**). */
import { NextResponse, type NextRequest } from 'next/server';
import type { ZodType } from 'zod';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import type { RequestUser } from '@/app/api/_lib/auth/user-resolution';
import { authLogger } from '@/app/lib/monitoring/logger';
import { withUnifiedRateLimit } from '@/app/api/_lib/middleware/unified-rate-limiter';
import { TIMED_OUT, readLimitedBody } from '@/app/lib/http/read-limited-body';
import { getClientIp } from '@/lib/client-ip';
import { isDbTimeoutError } from '@/lib/db-errors';
import type { AuditContext } from './management';

/** Management bodies are a few short fields. */
const MAX_BODY_BYTES = 4096;

/** Every management response is private: token metadata and the one-time plaintext must not be cached. */
const NO_STORE = { 'cache-control': 'no-store' };

export const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });

/** The same response for "no such project" and "not allowed". */
export const notFound = () => json({ error: 'Not found' }, 404);
export const badRequest = () => json({ error: 'Invalid request' }, 400);
/** For a caller who is known to exist but lacks a global role (the catalog's writes): not a team-scoped lookup. */
export const forbidden = () => json({ error: 'Forbidden' }, 403);
/** The GitHub installation was removed (uninstalled): the change is refused. */
export const installationRemoved = () =>
  json(
    { error: 'Installation was removed', code: 'INSTALLATION_REMOVED' },
    409
  );

/** 409: the workflow check (ADR-0028) is stopped in this environment, so it cannot be turned on or dismissed from. */
export const workflowScanStopped = () =>
  json(
    { error: 'The workflow check is stopped', code: 'WORKFLOW_SCAN_STOPPED' },
    409
  );

/** 409: the repository sync is stopped in this environment, so a new list cannot be requested. */
export const syncStopped = () =>
  json({ error: 'The repository sync is stopped', code: 'SYNC_STOPPED' }, 409);

/**
 * Only a user session (Bearer user JWT or the same-origin cookie) is accepted. A project token is not a JWT, so it
 * fails here with 401 like any other bad credential.
 */
export async function authenticate(
  request: NextRequest
): Promise<{ user: RequestUser } | { response: NextResponse }> {
  const result = await requireRequestUser(request);
  if (result.response) {
    const failed = result.response;
    return { response: json(await failed.json(), failed.status) };
  }
  return { user: result.user };
}

export function auditContext(
  request: NextRequest,
  user: RequestUser
): AuditContext {
  return {
    userId: user.id,
    ipAddress: getClientIp(request),
    userAgent: request.headers.get('user-agent'),
  };
}

/** Reads and validates a small JSON body. Null for anything that is not valid, too large, or too slow. */
export async function parseBody<T>(
  request: NextRequest,
  schema: ZodType<T>,
  maxBytes: number = MAX_BODY_BYTES
): Promise<T | null> {
  let raw: string | null | typeof TIMED_OUT;
  try {
    raw = await readLimitedBody(request, maxBytes);
  } catch {
    return null;
  }
  if (raw === null || raw === TIMED_OUT) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Write limit of the management routes, per user and path. The shared limiter only acts when UNIFIED_RATE_LIMITING is
 * `true` (its own switch) and fails over to its in-memory store when Redis is down.
 */
const WRITE_LIMITS = {
  customLimits: {
    windowMs: 60_000,
    maxRequests: { ADMIN: 30, USER: 30, anonymous: 10 },
    message: 'Too many requests',
    priority: 'high' as const,
  },
};

/**
 * Read limit (the notification GETs): looser than the write limit, but present, so that a script that polls cannot
 * turn each request into a database query.
 */
const READ_LIMITS = {
  customLimits: {
    windowMs: 60_000,
    maxRequests: { ADMIN: 120, USER: 120, anonymous: 20 },
    message: 'Too many requests',
    priority: 'high' as const,
  },
};

/**
 * Wraps a write handler (POST / PATCH / DELETE) with the unified rate limiter. `keyPath`: the route's template for a
 * route with a dynamic segment, so that the counter does not depend on the id in the URL.
 */
export function rateLimited<C>(
  handler: (request: NextRequest, context: C) => Promise<Response>,
  options: { keyPath?: string } = {}
): (request: NextRequest, context: C) => Promise<Response> {
  return withUnifiedRateLimit(handler, {
    ...WRITE_LIMITS,
    ...options,
  }) as (request: NextRequest, context: C) => Promise<Response>;
}

/** Wraps a read handler (GET) with the unified rate limiter at READ_LIMITS. */
export function readRateLimited<C>(
  handler: (request: NextRequest, context: C) => Promise<Response>,
  options: { keyPath?: string } = {}
): (request: NextRequest, context: C) => Promise<Response> {
  return withUnifiedRateLimit(handler, { ...READ_LIMITS, ...options }) as (
    request: NextRequest,
    context: C
  ) => Promise<Response>;
}

export const issuanceDisabled = () =>
  json({ error: 'Token issuance is disabled', code: 'ISSUANCE_DISABLED' }, 503);

/**
 * Nothing about the failure reaches the client; the server log has the error (never a token). A database statement, lock,
 * transaction or pooled-connection wait timeout is a request that can be retried, so it is a 503 with Retry-After, not a 500.
 */
export function serverError(message: string, error: unknown, userId?: string) {
  authLogger?.error(message, { userId }, error as Error);
  if (isDbTimeoutError(error)) {
    return NextResponse.json(
      { error: 'Service temporarily unavailable', code: 'DB_TIMEOUT' },
      { status: 503, headers: { ...NO_STORE, 'Retry-After': '5' } }
    );
  }
  return json({ error: 'Internal server error' }, 500);
}

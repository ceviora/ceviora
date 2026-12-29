import { NextResponse } from 'next/server';
import { isDbTimeoutError } from '@/lib/db-errors';

/**
 * The 503 response for a database statement timeout (57014), lock timeout (55P03) or interactive-transaction timeout
 * (P2028: no connection within maxWait, or past the timeout) or a wait for a free pooled connection that ran out,
 * or null for any other error.
 * A route puts it first in its catch: a timeout is a request that can be retried, not a server bug, so it must not
 * become a generic 500 (which counts against the error-rate SLO) or, worse, a 200.
 *
 *   } catch (error) {
 *     const timeout = dbTimeoutResponseOrNull(error);
 *     if (timeout) return timeout;
 *     ...
 *
 * The body is fixed: nothing from the Prisma / driver error reaches the client (CWE-209).
 */
export function dbTimeoutResponseOrNull(error: unknown): NextResponse | null {
  if (!isDbTimeoutError(error)) return null;
  return NextResponse.json(
    { error: 'Service temporarily unavailable', code: 'DB_TIMEOUT' },
    { status: 503, headers: { 'Retry-After': '5' } }
  );
}

/**
 * A 503 with the body the route gives and `Retry-After: 2` (about the time the checks in flight need): a request that
 * can be retried, for a refusal that is not the client's doing.
 */
export function serviceUnavailableResponse(
  body: Record<string, unknown>
): NextResponse {
  return NextResponse.json(body, {
    status: 503,
    headers: { 'Retry-After': '2' },
  });
}

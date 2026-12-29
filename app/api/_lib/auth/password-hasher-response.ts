import type { NextResponse } from 'next/server';
import { isPasswordHasherUnavailable } from '@/app/lib/auth/password-hasher';
import { serviceUnavailableResponse } from '@/app/api/_lib/utils/db-error-response';

/**
 * The 503 response for a password hasher (the bcrypt threads) that cannot answer, with the body the route gives, or null
 * for any other error. Like a database timeout it is a request that can be retried, not a wrong password: the route
 * counts no failed attempt.
 *
 *   } catch (error) {
 *     const unavailable = passwordHasherUnavailableResponseOrNull(error, { error: 'Service temporarily unavailable' });
 *     if (unavailable) return unavailable;
 */
export function passwordHasherUnavailableResponseOrNull(
  error: unknown,
  body: Record<string, unknown>
): NextResponse | null {
  return isPasswordHasherUnavailable(error)
    ? serviceUnavailableResponse(body)
    : null;
}

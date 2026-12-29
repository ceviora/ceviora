import { NextResponse } from 'next/server';

// Its own module (not rateLimiter.ts): the tests of the routes replace that module whole, and the 429 must still be built
/**
 * The 429 for a refused `rateLimiterService.check`: the message and a Retry-After of at least 1 second (`fallbackS`
 * when the check gave none).
 */
export function rateLimitedResponse(
  message: string,
  retryAfter: number | undefined,
  fallbackS: number
): NextResponse {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: { 'Retry-After': String(Math.max(1, retryAfter ?? fallbackS)) },
    }
  );
}

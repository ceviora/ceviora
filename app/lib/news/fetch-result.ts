/**
 * What a feed fetch leaves in security_news_sources: `lastFetchStatus` and `lastFetchError` (VarChar 16 / 64). The
 * error is a code from a closed vocabulary, never a message: no host, IP, URL or library text reaches the column, the
 * API or a response.
 */
import { z } from 'zod';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';

export const FETCH_STATUSES = ['ok', 'not_modified', 'error'] as const;
export const FetchStatusSchema = z.enum(FETCH_STATUSES);
export type FetchStatus = z.infer<typeof FetchStatusSchema>;

const FIXED_CODES = [
  'timeout',
  'network',
  'too-large',
  'dtd',
  'parse',
  'dns-failure',
  'too-many-redirects',
  'unexpected-304',
  'partial',
  'robots-disallowed',
  'robots-unavailable',
  'unknown',
] as const;

/** `url-not-allowed:<reason>`, `http-status:<3 digits>`, or one of FIXED_CODES. 64 characters at most. */
export const FetchErrorCodeSchema = z
  .string()
  .max(64)
  .regex(
    new RegExp(
      `^(?:${FIXED_CODES.join('|')}|http-status:[1-5]\\d\\d|url-not-allowed:[a-z-]{1,40})$`
    )
  );
export type FetchErrorCode = z.infer<typeof FetchErrorCodeSchema>;

/** `http-status:<status>` for a 100-599 status; `unknown` for anything else. */
export function httpStatusCode(status: number): FetchErrorCode {
  const code = `http-status:${status}`;
  return FetchErrorCodeSchema.safeParse(code).success ? code : 'unknown';
}

/** An error of the fetch with its code. `retryable` false: the next attempt of this run would fail the same way. */
export class FeedFetchError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code: FetchErrorCode = 'unknown'
  ) {
    super(message);
    this.name = 'FeedFetchError';
  }
}

/** The code for any error thrown while fetching one feed. */
export function classifyFetchError(error: unknown): FetchErrorCode {
  if (error instanceof FeedFetchError) return error.code;
  if (error instanceof UnsafeOutboundUrlError) {
    if (error.code === 'dns-failure' || error.code === 'too-many-redirects')
      return error.code;
    const code = `url-not-allowed:${error.code}`;
    return FetchErrorCodeSchema.safeParse(code).success
      ? code
      : 'url-not-allowed:invalid-url';
  }
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
    return 'timeout';
  if (error instanceof TypeError) return 'network';
  return 'unknown';
}

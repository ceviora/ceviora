/**
 * Reads a request body while counting its bytes, so an oversized or chunked (no Content-Length) body is cut off at the
 * limit instead of being buffered whole, and a body that has not arrived within the deadline is abandoned (a client
 * sending slowly ties up a request).
 */
import type { NextRequest } from 'next/server';
import { readLimitedStream } from '@/lib/http/read-limited-response';

export const BODY_DEADLINE_MS = 30_000;
export const TIMED_OUT = Symbol('timed out');

class BodyTooLarge extends Error {}

/** The body bytes; null when larger than `maxBytes`; TIMED_OUT when they did not arrive within `deadlineMs`. */
export async function readLimitedBodyBytes(
  request: NextRequest | Request,
  maxBytes: number,
  deadlineMs: number = BODY_DEADLINE_MS
): Promise<Buffer | null | typeof TIMED_OUT> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(TIMED_OUT), deadlineMs);
  try {
    return await readLimitedStream(
      request.body,
      request.headers.get('content-length'),
      maxBytes,
      () => new BodyTooLarge(),
      deadline.signal
    );
  } catch (error) {
    if (error === TIMED_OUT) return TIMED_OUT;
    if (error instanceof BodyTooLarge) return null;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The body text; null when it is larger than `maxBytes`; TIMED_OUT when it did not arrive within `deadlineMs`. */
export async function readLimitedBody(
  request: NextRequest | Request,
  maxBytes: number,
  deadlineMs: number = BODY_DEADLINE_MS
): Promise<string | null | typeof TIMED_OUT> {
  const bytes = await readLimitedBodyBytes(request, maxBytes, deadlineMs);
  if (bytes === null) return null;
  if (bytes === TIMED_OUT) return TIMED_OUT;
  return new TextDecoder().decode(bytes);
}

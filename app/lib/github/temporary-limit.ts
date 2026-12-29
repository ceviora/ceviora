/**
 * Whether a GitHub answer is a temporary limit (ADR-0026 §3). Pure: no secret, no I/O, so both the worker's client
 * (`app/lib/github-app/client.ts`, which holds the App's key) and the web's client (`web-client.ts`, which must not
 * import the worker's code) share the one rule.
 */

/** GitHub names the secondary limit in the message of a 403 that carries no `retry-after`. */
const SECONDARY_MESSAGE = /secondary rate limit/i;

/** Whether `retry-after` is a number of seconds above 0 that can be waited (not absent, empty, 0 or text). */
export function hasUsableRetryAfter(headers: Headers): boolean {
  const after = Number(headers.get('retry-after'));
  return headers.has('retry-after') && Number.isFinite(after) && after > 0;
}

/**
 * A rate limit is a 429, or a 403 with `retry-after` (present, usable or not), an empty budget
 * (`x-ratelimit-remaining: 0`), or a message that names the secondary limit. Any other 403 is a refusal.
 */
export function isTemporaryLimit(
  status: number,
  headers: Headers,
  message: string | undefined
): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return (
    headers.get('x-ratelimit-remaining') === '0' ||
    headers.has('retry-after') ||
    SECONDARY_MESSAGE.test(message ?? '')
  );
}

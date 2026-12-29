// The one place the CLI sends a GitHub token over HTTP (ceviora-issues and ceviora-replay). The token goes only into the
// authorization header of the request to the URL the caller built from GITHUB_API_URL, a redirect is never followed
// (C6, ADR-0024), the request has a timeout, and the answer is read with a size limit. No dependencies.

import {
  BodyTooLargeError,
  readCapped as readCappedBody,
} from './read-capped.mjs';

export class GithubApiError extends Error {}

const tooLarge = () =>
  Object.assign(new GithubApiError('the answer is larger than the limit'), {
    tooLarge: true,
  });

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * How long to wait before retrying an answer, or null when it is not worth retrying. Pure: the clock is a parameter.
 * 429 and a 403 that says "rate limit" wait for `retry-after` or `x-ratelimit-reset`; a 5xx backs off exponentially.
 * Returns { waitMs, tooLong } so the caller can refuse a wait above its limit.
 */
export function retryDecision({ status, headers, attempt, nowMs, maxWaitMs }) {
  const limited =
    status === 429 ||
    (status === 403 &&
      (headers.get('retry-after') ||
        headers.get('x-ratelimit-remaining') === '0'));
  if (!limited && status < 500) return null;
  let waitMs = 1000 * 2 ** attempt;
  if (limited) {
    const retryAfter = Number(headers.get('retry-after'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (Number.isFinite(retryAfter) && retryAfter > 0)
      waitMs = retryAfter * 1000;
    else if (Number.isFinite(reset) && reset > 0)
      waitMs = Math.max(reset * 1000 - nowMs, 0) + 1000;
    else waitMs = 60_000;
  }
  return { waitMs, tooLong: waitMs > maxWaitMs, limited };
}

/** The body as text, never more than `maxBytes` (read-capped.mjs); a body over the limit is a `GithubApiError` with `tooLarge`. */
export async function readCapped(response, maxBytes) {
  try {
    return await readCappedBody(response, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw tooLarge();
    throw error;
  }
}

/**
 * One request. `where` names it in error messages (never the token or the query). Options:
 *   raw        return the body text instead of parsing JSON
 *   allow404   return null for a 404
 *   retry      { sleep, nowMs, retries, maxWaitMs } to wait out rate limits and 5xx; without it nothing is retried
 */
export async function githubRequest({
  fetchImpl,
  url,
  method = 'GET',
  token,
  userAgent,
  accept = 'application/vnd.github+json',
  body,
  where,
  raw = false,
  allow404 = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  retry = null,
  onCall = () => {},
}) {
  for (let attempt = 0; ; attempt++) {
    let response;
    onCall();
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          accept,
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': userAgent,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        // A redirect would carry the token to another host: never follow one
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GithubApiError(
        `${where} failed (${error?.name === 'TimeoutError' ? 'timeout' : 'network error'})`
      );
    }
    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new GithubApiError(
        `${where} answered with a redirect, which is not followed`
      );
    }
    if (response.status === 404 && allow404) return null;
    const decision = retry
      ? retryDecision({
          status: response.status,
          headers: response.headers,
          attempt,
          nowMs: retry.nowMs(),
          maxWaitMs: retry.maxWaitMs,
        })
      : null;
    if (decision) {
      if (attempt >= retry.retries)
        throw new GithubApiError(
          `${where} answered ${response.status} (retries exhausted)`
        );
      if (decision.tooLong)
        throw new GithubApiError(
          `${where} is rate limited for more than ${retry.maxWaitMs / 60_000} minutes`
        );
      await retry.sleep(decision.waitMs);
      continue;
    }
    if (!response.ok)
      throw Object.assign(
        new GithubApiError(`${where} answered ${response.status}`),
        { status: response.status }
      );
    let text;
    try {
      text = await readCapped(response, maxBytes);
    } catch (error) {
      if (error instanceof GithubApiError)
        throw Object.assign(new GithubApiError(`${where}: ${error.message}`), {
          tooLarge: error.tooLarge === true,
        });
      throw new GithubApiError(
        `${where} answered with something that is not readable`
      );
    }
    if (raw) return text;
    try {
      return JSON.parse(text);
    } catch {
      throw new GithubApiError(
        `${where} answered with something that is not JSON`
      );
    }
  }
}

/**
 * The rule of the unified limiter about who a request is counted as, and the login limit that both limiters' tables
 * share (unified-rate-limiter.ts, rateLimiter.ts).
 */
import {
  LOGIN_PATH,
  REFRESH_PATH,
  decodedPath,
} from '@/app/api/_lib/auth/auth-paths';

/**
 * Endpoints that are always counted by the client address (anonymous limits), whatever token the request carries.
 * They are the ones an attacker calls to get an identity (login, refresh): a valid token of any account must not
 * move the counter from the address to that account, which would let one address try as many passwords as it has
 * tokens. A route that creates or issues an identity (a register, a second factor) is added here and to
 * `rateLimitConfigs` together; limiter-leftovers.test.ts ties both to the route file and requires every
 * session-minting path to be here.
 */
const IP_ONLY_PATHS = [LOGIN_PATH, REFRESH_PATH] as const;

export function isIpOnlyPath(pathname: string): boolean {
  // decoded: `/api/auth/%6cogin` is the login route once Next decodes it
  const decoded = decodedPath(pathname);
  return IP_ONLY_PATHS.some(path => decoded === path);
}

/** The role whose allowance a database role gets: SUPER_ADMIN has the ADMIN allowance (it is not in the limit tables). */
export function rateLimitRole(role: string): string {
  return role === 'SUPER_ADMIN' ? 'ADMIN' : role;
}

/**
 * The login limit, shared by both limiters' tables (rateLimiter.ts `rateLimitConfigs`, unified-rate-limiter.ts
 * `UNIFIED_RATE_LIMIT_CONFIGS`) so that the two cannot drift apart.
 */
// Identity paths are counted by client address, so only `anonymous` takes effect. Frozen (deeply): both tables share it. ADMIN / USER stay because the unified `RateLimitRule` type requires them.
export const LOGIN_RATE_LIMIT = Object.freeze({
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxRequests: Object.freeze({
    ADMIN: 10,
    USER: 10,
    anonymous: 5,
  }),
  message: 'Too many login attempts, please try again later',
} as const);

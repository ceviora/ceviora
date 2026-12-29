/**
 * The account lock that failed logins set, and how it differs from a lock an operator sets. No Next.js dependency:
 * the custom server bundles the user resolution that reads this.
 *
 * Both locks are `users.lockedUntil`. Anyone who knows an email address can cause the first one, so it refuses new
 * logins only: it must not end the sessions the user already has. An operator's lock ends them.
 */

/** Failed logins in a row that lock the account. */
export const MAX_LOGIN_ATTEMPTS = 5;
/** How long that lock lasts, in milliseconds. A lock in force is never extended (`recordFailedLogin`). */
export const LOCKOUT_DURATION = 15 * 60 * 1000;

/**
 * Whether a lock refuses the sessions the user already has: true for a lock in force that failed logins cannot have
 * set, because the count is below the limit or more time is left than such a lock ever has. The count alone does not
 * tell them apart: it goes back to 0 only with a successful login, so an attacked account keeps a high one, and an
 * operator's lock on it has to hold. In its last LOCKOUT_DURATION an operator's lock on such an account reads as one
 * of failed logins, unless the count is set to 0 with it (ADR-0027). A count that is not a number refuses.
 */
export function lockRefusesSessions(
  lockedUntil: Date,
  failedLoginAttempts: unknown,
  now: Date
): boolean {
  const left = lockedUntil.getTime() - now.getTime();
  if (left <= 0) return false;
  const setByFailedLogins =
    typeof failedLoginAttempts === 'number' &&
    failedLoginAttempts >= MAX_LOGIN_ATTEMPTS &&
    left <= LOCKOUT_DURATION;
  return !setByFailedLogins;
}

import { normalizeSharedSecret } from './safe-equal';

/** The longest a previous secret may stay valid after its expiry date is set: a rotation is a short window. */
export const PREVIOUS_SECRET_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The previous secret of a rotation, or '' when it must not be accepted. It counts only when it is a valid shared
 * secret that differs from the current one and `expiresAtRaw` (ISO 8601) is in the future and at most
 * PREVIOUS_SECRET_MAX_WINDOW_MS away; a missing, unreadable, past or too distant date drops it (fail-closed).
 * `now` is injected so that the decision is deterministic.
 *
 * A date further away than the window is only dropped until it comes within 7 days; it does not disable the previous
 * secret for good. To disable it, remove the secret (file) and the date.
 */
export function previousSecretIfWithinWindow(
  previous: string | undefined,
  current: string,
  expiresAtRaw: string | undefined,
  now: Date
): string {
  const value = normalizeSharedSecret(previous);
  if (!value || value === current) return '';
  const expiry = Date.parse((expiresAtRaw ?? '').trim());
  const left = expiry - now.getTime();
  if (
    Number.isFinite(expiry) &&
    left > 0 &&
    left <= PREVIOUS_SECRET_MAX_WINDOW_MS
  )
    return value;
  return '';
}

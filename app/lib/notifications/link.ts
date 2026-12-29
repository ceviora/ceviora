/**
 * The link of an in-app notification: a path inside this app, never a URL (PTL-8', SEC-2). Pure (no server imports):
 * the worker checks it before it stores a link, the API checks it again before it returns one, and the bell checks it
 * a third time before it renders an href. The same function everywhere, so the three cannot drift apart.
 *
 * What passes: starts with exactly one `/`, then no whitespace and no control character. `//evil` (protocol-relative),
 * `/\evil` (browsers read `\` as `/`), `javascript:...`, `https://evil` and anything with a control character
 * (a newline, a tab, NUL) do not. Also refused: a `.` or `..` segment (a path that climbs out of where it points,
 * `/dashboard/../x`, written or percent-encoded) and an encoded slash or backslash (`%2f`, `%5c`) anywhere: a router or
 * a proxy in front may decode them into a separator after this check.
 */
export const NOTIFICATION_LINK_PATTERN = /^\/(?![/\\])[^\s\u0000-\u001f]*$/;
/** The column is VARCHAR(512). */
export const NOTIFICATION_LINK_MAX = 512;
/** Where a notification whose link does not pass leads instead (the bell). */
export const FALLBACK_LINK = '/dashboard';

const ENCODED_SEPARATOR = /%(2f|5c)/i;
const DOT_SEGMENT = /^(\.|%2e){1,2}$/i;

export function isSafeNotificationLink(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > NOTIFICATION_LINK_MAX ||
    !NOTIFICATION_LINK_PATTERN.test(value) ||
    ENCODED_SEPARATOR.test(value)
  )
    return false;
  const path = value.split(/[?#]/, 1)[0]!;
  return !path.split('/').some(segment => DOT_SEGMENT.test(segment));
}

/** The link when it is safe, else null. */
export function safeNotificationLink(value: unknown): string | null {
  return isSafeNotificationLink(value) ? value : null;
}

/** For rendering: the link when it is safe, else the dashboard. */
export function displayNotificationLink(value: unknown): string {
  return isSafeNotificationLink(value) ? value : FALLBACK_LINK;
}

/**
 * Where to go after signing in: the `next` the dashboard gate (proxy.ts) and the GitHub install callback put in
 * `/login?next=`. Only a path of this site's dashboard counts, plus the one page of the invitation email (below);
 * anything else (another origin, `//host`, a backslash, a scheme, control characters, any other path) is the dashboard
 * itself, so `next` cannot be an open redirect.
 */
import { INVITATION_PAGE_PATH } from '@/app/lib/teams/invitation-path';

export const DEFAULT_NEXT = '/dashboard';

const MAX_LENGTH = 512;
const BASE = 'http://next.invalid';

export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LENGTH)
    return DEFAULT_NEXT;
  // One slash, then a path character: `//host` and `/\host` are read by browsers as another host
  if (!/^\/(?![/\\])/.test(raw)) return DEFAULT_NEXT;
  if (/[\u0000-\u001f\u007f\\\s]/.test(raw)) return DEFAULT_NEXT;
  let url: URL;
  try {
    url = new URL(raw, BASE);
  } catch {
    return DEFAULT_NEXT;
  }
  if (url.origin !== BASE) return DEFAULT_NEXT;
  const path = url.pathname;
  if (
    path !== '/dashboard' &&
    !path.startsWith('/dashboard/') &&
    path !== INVITATION_PAGE_PATH
  )
    return DEFAULT_NEXT;
  return `${path}${url.search}`;
}

/** Where a visitor who is already signed in goes from `/login?next=` (the page's search params as Next gives them). */
export const afterSignInPath = (
  params: Record<string, string | string[] | undefined>
): string => safeNextPath(params['next']);

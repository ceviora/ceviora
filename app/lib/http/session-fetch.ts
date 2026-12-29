/**
 * `fetch` for the signed-in screens: when the access token has expired (401) it asks `POST /api/auth/refresh` for a
 * new session once and repeats the request once.
 *
 *   refresh 200  -> the request is repeated (once)
 *   probe 200    -> (another tab refreshed meanwhile) the session is valid: a GET / HEAD is repeated (once), any other
 *                   method is not (it got a 401 for a reason the probe cannot explain: do not apply it twice)
 *   refresh 409  -> another request (maybe another tab) is rotating the same token: wait 250 ms, then repeat
 *   refresh 401  -> the session is over: go to `/login?next=<path+query>` (unless `expired: 'none'`)
 *   429 / 503 / network failure -> the session is not known to be over: no redirect, the original 401 is returned
 *
 * One refresh at a time per tab (one shared Promise) and per browser (`navigator.locks`, skipped where it does not
 * exist). Inside the lock `GET /api/auth/me` is tried first: another tab may have refreshed already, and then the
 * rotating refresh token must not be spent a second time. `/api/auth/{login,refresh,logout}` never trigger a refresh.
 */
import { safeNextPath } from '@/app/login/next';
import {
  LOGIN_PATH,
  LOGOUT_PATH,
  REFRESH_PATH,
  decodedPath,
} from '@/app/api/_lib/auth/auth-paths';

export { REFRESH_PATH };
const PROBE_PATH = '/api/auth/me';
const LOCK_NAME = 'ceviora-session-refresh';
const RACED_WAIT_MS = 250;
/** How long a rotation before leaving the page is waited for; past it the tab leaves anyway (the rotation is optional). */
export const LEAVE_WAIT_MS = 3000;
const EXCLUDED_PATHS = new Set([LOGIN_PATH, REFRESH_PATH, LOGOUT_PATH]);
// Only these may be repeated when the session turned out to be valid already (see afterRefresh)
const SAFE_TO_REPEAT = new Set(['GET', 'HEAD']);

export interface SessionFetchOptions {
  /**
   * What to do when the session turns out to be over. `login` (default) sends the tab to the login page;
   * `none` only returns the 401 (for checks that run on public pages as well, such as `/api/auth/me`).
   */
  expired?: 'login' | 'none';
}

type RefreshOutcome = 'refreshed' | 'already-valid' | 'expired' | 'unavailable';

/** `ready`: rotated; `expired`: the session is over (the tab is on its way to the login page); `unknown`: not known. */
export type LeaveOutcome = 'ready' | 'expired' | 'unknown';

export interface SessionFetchDeps {
  fetch: typeof fetch;
  /** Leave the page for `url` (a full navigation). */
  navigate: (url: string) => void;
  /** Where the tab is now (`pathname` + `search` are used for `next`). */
  location: () => { origin: string; pathname: string; search: string };
  /** `navigator.locks.request`-shaped; undefined where the Web Locks API does not exist. */
  lock?: (
    name: string,
    run: () => Promise<RefreshOutcome>
  ) => Promise<RefreshOutcome>;
  wait: (ms: number) => Promise<void>;
}

const normalizePath = (pathname: string): string =>
  decodedPath(pathname).toLowerCase();

const methodOf = (input: RequestInfo | URL, init?: RequestInit): string =>
  (
    init?.method ??
    (typeof Request !== 'undefined' && input instanceof Request
      ? input.method
      : 'GET')
  ).toUpperCase();

export function createSessionFetch(deps: SessionFetchDeps) {
  let inflight: Promise<RefreshOutcome> | null = null;
  let navigating = false;

  const target = (input: RequestInfo | URL): URL | null => {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    try {
      return new URL(raw, deps.location().origin);
    } catch {
      return null;
    }
  };

  const goToLogin = (): void => {
    const { pathname, search } = deps.location();
    // Already on the login page: going there again would only reload it in a loop
    if (normalizePath(pathname) === '/login' || navigating) return;
    navigating = true;
    const next = safeNextPath(`${pathname}${search}`);
    deps.navigate(`/login?next=${encodeURIComponent(next)}`);
  };

  const postRefresh = async (): Promise<RefreshOutcome> => {
    let response: Response;
    try {
      response = await deps.fetch(REFRESH_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    } catch {
      return 'unavailable';
    }
    if (response.status === 200) return 'refreshed';
    if (response.status === 409) {
      await deps.wait(RACED_WAIT_MS);
      return 'refreshed';
    }
    if (response.status === 401) return 'expired';
    return 'unavailable';
  };

  const refreshOnce = async (skipProbe: boolean): Promise<RefreshOutcome> => {
    // Another tab may have refreshed while this one waited for the lock: the cookies are then already good. Not when
    // the request that failed was the probe itself (asking again would only repeat it)
    if (!skipProbe) {
      try {
        const probe = await deps.fetch(PROBE_PATH, {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (probe.ok) return 'already-valid';
      } catch {
        return 'unavailable';
      }
    }
    return postRefresh();
  };

  /** Refresh the session; every caller in this tab shares one run. */
  const refreshSession = (skipProbe = false): Promise<RefreshOutcome> => {
    if (!inflight) {
      const run = deps.lock
        ? deps.lock(LOCK_NAME, () => refreshOnce(skipProbe))
        : refreshOnce(skipProbe);
      inflight = run
        .catch((): RefreshOutcome => 'unavailable')
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };

  const isEligible = (url: URL | null): url is URL =>
    url !== null &&
    url.origin === deps.location().origin &&
    !EXCLUDED_PATHS.has(normalizePath(url.pathname));

  /** What to answer once the refresh is over, given the 401 the request first got. */
  const afterRefresh = async (
    outcome: RefreshOutcome,
    repeat: () => Promise<Response>,
    safeToRepeat: boolean,
    first: Response,
    expired: 'login' | 'none'
  ): Promise<Response> => {
    // One repeat only: whatever comes back is the answer
    if (outcome === 'refreshed') return repeat();
    if (outcome === 'already-valid') return safeToRepeat ? repeat() : first;
    if (outcome === 'expired' && expired === 'login') goToLogin();
    return first;
  };

  const sessionFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
    options: SessionFetchOptions = {}
  ): Promise<Response> => {
    const url = target(input);
    const eligible = isEligible(url);
    // A Request body can be read once: keep a copy for the repeat
    const again =
      eligible && typeof Request !== 'undefined' && input instanceof Request
        ? input.clone()
        : input;

    const first = await deps.fetch(input, init);
    if (first.status !== 401 || !eligible) return first;

    const outcome = await refreshSession(
      normalizePath(url.pathname) === PROBE_PATH
    );
    return afterRefresh(
      outcome,
      () => deps.fetch(again, init),
      SAFE_TO_REPEAT.has(methodOf(input, init)),
      first,
      options.expired ?? 'login'
    );
  };

  /**
   * Rotate the session before the tab leaves for a flow that comes back with a plain navigation (GitHub's
   * authorization), so the access token does not run out on the way. The probe is skipped; when the run joined one
   * that was already going in this tab and found the session valid without rotating, it rotates once more. Waits at
   * most `LEAVE_WAIT_MS`. A session that is over sends the tab to the login page, as `sessionFetch` does.
   */
  const refreshBeforeLeaving = (): Promise<LeaveOutcome> => {
    const run = async (): Promise<LeaveOutcome> => {
      let outcome = await refreshSession(true);
      if (outcome === 'already-valid') outcome = await refreshSession(true);
      if (outcome === 'refreshed') return 'ready';
      if (outcome === 'expired') {
        goToLogin();
        return 'expired';
      }
      return 'unknown';
    };
    const late = deps.wait(LEAVE_WAIT_MS).then((): LeaveOutcome => 'unknown');
    return Promise.race([run(), late]);
  };

  return { sessionFetch, refreshSession, refreshBeforeLeaving };
}

const browserDeps = (): SessionFetchDeps => ({
  fetch: (input, init) => globalThis.fetch(input, init),
  navigate: url => window.location.assign(url),
  location: () => ({
    origin: window.location.origin,
    pathname: window.location.pathname,
    search: window.location.search,
  }),
  lock:
    typeof navigator !== 'undefined' && navigator.locks
      ? (name, run) => navigator.locks.request(name, run)
      : undefined,
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
});

let shared: ReturnType<typeof createSessionFetch> | null = null;
const instance = () => (shared ??= createSessionFetch(browserDeps()));

export const sessionFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: SessionFetchOptions
): Promise<Response> => instance().sessionFetch(input, init, options);

/** See `refreshBeforeLeaving` in `createSessionFetch`. */
export const refreshSessionNow = (): Promise<LeaveOutcome> =>
  instance().refreshBeforeLeaving();

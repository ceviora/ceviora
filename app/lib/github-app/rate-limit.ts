/**
 * What the worker remembers about GitHub's limits and about installations that look gone (in memory, per process).
 *
 * - A primary limit (an installation token's budget) pauses that installation until GitHub's reset time; a secondary
 *   limit pauses every request of the App, and so does an empty budget of the App's own JWT (the `app` limit: the
 *   installation check and the token request, until the reset, or the longer of it and a usable `retry-after` and at
 *   least 60 seconds, 60 minutes at most; it is logged once per pause).
 *   Nothing is requested before the time: the pickup skips, the daily job stops.
 * - Secondary limits that keep coming wait longer: a limit within 15 minutes of the end of the last pause is a repeat, and
 *   from the second one the wait is 60 s x 2^(n-1) (up to 60 minutes) when that is more than GitHub asked for. The 5th in
 *   a row is logged once, and the App keeps trying at the capped interval. The count is in memory (a restart resets it).
 *   The streak is measured from the end of the last secondary pause only: a pause of the `app` limit does not move it,
 *   unless GitHub sent a usable `retry-after` with it (then the secondary rule applies to it too).
 * - A failed installation check is not tried again for a while, and an installation that failed and has not succeeded
 *   since is listed after the ones that did not fail (its mark in the database is not changed: the mark's age is what the
 *   alert and the screen read).
 * - A 404 on the installation is a reason to remove it only if GitHub is otherwise answering: three of them with no
 *   answer in between (GitHub or the App's key misbehaving, not three uninstalls) write nothing.
 */
import { logger } from '@/app/lib/monitoring/logger';
import { GithubApiError } from './client';

const PROBE_WINDOW_MS = 10 * 60 * 1000;
export const NOT_FOUND_BRAKE = 3;
export const INSTALLATION_RETRY_MS = 5 * 60 * 1000;
const SECONDARY_BASE_MS = 60 * 1000;
const SECONDARY_MAX_MS = 60 * 60 * 1000;
// A marked repository is tried again after ERROR_RETRY_AFTER_MS (10 minutes) plus a tick, so a limit that comes back
// with that retry is a repeat, not a new start
const SECONDARY_STREAK_WINDOW_MS = 15 * 60 * 1000;
const SECONDARY_ALERT_AT = 5;
/** The most installations remembered as failing (their ids go into a query of the pickup). */
export const FAILING_MAX = 5000;

export class RateLimitGate {
  private allUntil = 0;
  /** The end of the last pause of the `app` limit (the log of a new one is not repeated before it). */
  private appUntil = 0;
  /** The end of the last secondary pause (the streak of secondary limits is measured from it, not from an `app` pause). */
  private secondaryUntil = 0;
  private secondaryStreak = 0;
  private readonly installationUntil = new Map<string, number>();
  private readonly deferredUntil = new Map<string, number>();
  /** Internal ids of the installations that failed and have not succeeded since, the oldest failure first. */
  private readonly failing = new Set<string>();
  private probes: Array<{ at: number; found: boolean }> = [];

  constructor(private readonly now: () => Date) {}

  /** Records a rate-limited error; other errors are ignored. */
  record(installationGithubId: bigint | string, error: unknown): void {
    if (!(error instanceof GithubApiError) || error.kind !== 'rate-limited')
      return;
    const asked = error.retryAfterMs ?? SECONDARY_BASE_MS;
    const at = this.now().getTime();
    if (error.limit === 'primary')
      this.holdInstallation(installationGithubId, asked);
    else if (error.limit === 'app')
      this.recordApp(at, asked, error.alsoSecondary === true);
    else {
      const until = at + this.secondaryWait(asked);
      this.secondaryUntil = Math.max(this.secondaryUntil, until);
      this.allUntil = Math.max(this.allUntil, until);
      // a secondary limit that came with an empty budget also holds the installation of the token until the reset
      if (error.installationWaitMs)
        this.holdInstallation(installationGithubId, error.installationWaitMs);
    }
  }

  /**
   * An empty budget of the App's own JWT. A usable `retry-after` with it is GitHub's secondary rule as well, so that one
   * counts in the secondary streak (the wait is the longer of the streak's and the one asked for).
   */
  private recordApp(at: number, asked: number, alsoSecondary: boolean): void {
    const wait = alsoSecondary ? this.secondaryWait(asked) : asked;
    // not repeated while an App pause is on (requests in flight come back with the same limit); a secondary pause is not one
    if (at >= this.appUntil)
      logger.error('GitHub App budget is empty, every request is paused', {
        metadata: { limit: 'app', waitMs: wait },
      });
    this.appUntil = Math.max(this.appUntil, at + wait);
    if (alsoSecondary)
      this.secondaryUntil = Math.max(this.secondaryUntil, at + wait);
    this.allUntil = Math.max(this.allUntil, at + wait);
  }

  private holdInstallation(installationGithubId: bigint | string, ms: number) {
    const key = String(installationGithubId);
    this.installationUntil.set(
      key,
      Math.max(this.now().getTime() + ms, this.installationUntil.get(key) ?? 0)
    );
  }

  /**
   * The wait for a secondary limit. A failure that comes while the pause is still on belongs to requests that were
   * already in flight, so it is not a new repeat.
   */
  private secondaryWait(asked: number): number {
    const at = this.now().getTime();
    if (at < this.allUntil) return asked;
    const repeat =
      this.secondaryStreak > 0 &&
      at - this.secondaryUntil <= SECONDARY_STREAK_WINDOW_MS;
    this.secondaryStreak = repeat ? this.secondaryStreak + 1 : 1;
    if (this.secondaryStreak < 2) return asked;
    const backoff = Math.min(
      SECONDARY_MAX_MS,
      SECONDARY_BASE_MS * 2 ** Math.min(this.secondaryStreak - 1, 10)
    );
    const wait = Math.min(SECONDARY_MAX_MS, Math.max(asked, backoff));
    if (this.secondaryStreak === SECONDARY_ALERT_AT)
      logger.error('GitHub App secondary rate limit keeps coming back', {
        metadata: { count: this.secondaryStreak, waitMs: wait },
      });
    return wait;
  }

  /** The installations (GitHub ids) a primary limit holds now. */
  blockedInstallations(): string[] {
    const at = this.now().getTime();
    return [...this.installationUntil]
      .filter(([, until]) => until > at)
      .map(([id]) => id);
  }

  /** Whether every request is paused now (a secondary limit, or an empty budget of the App's own JWT). */
  allBlocked(): boolean {
    return this.allUntil > this.now().getTime();
  }

  /** Whether requests for this installation are paused now (its own limit, or the App's). */
  isBlocked(installationGithubId: bigint | string): boolean {
    const at = this.now().getTime();
    return (
      this.allUntil > at ||
      (this.installationUntil.get(String(installationGithubId)) ?? 0) > at
    );
  }

  deferInstallation(installationId: string): void {
    this.deferredUntil.set(
      installationId,
      this.now().getTime() + INSTALLATION_RETRY_MS
    );
  }

  /** A check or a listing of the installation failed: wait for a while, and list it after the others from now on. */
  installationFailed(installationId: string): void {
    this.deferInstallation(installationId);
    // the order of the set is the order of the failures: a new failure goes to the end
    this.failing.delete(installationId);
    this.failing.add(installationId);
    // a bound for the query that carries the ids (a failure that lasts for days must not grow it without end): the oldest go
    if (this.failing.size > FAILING_MAX)
      this.failing.delete(this.failing.values().next().value!);
  }

  /** The installation was listed (or is gone, or not listable): it is no longer behind the others. */
  installationSucceeded(installationId: string): void {
    this.failing.delete(installationId);
  }

  /** The installations (internal ids) that failed and have not succeeded since, the oldest failure first. */
  failingInstallations(): string[] {
    return [...this.failing];
  }

  /** The installations (internal ids) that wait out a failed check now. */
  deferredInstallations(): string[] {
    const at = this.now().getTime();
    return [...this.deferredUntil]
      .filter(([, until]) => until > at)
      .map(([id]) => id);
  }

  isDeferred(installationId: string): boolean {
    return (this.deferredUntil.get(installationId) ?? 0) > this.now().getTime();
  }

  /** An answer of GitHub about an installation: found (active or suspended) or 404. */
  recordProbe(found: boolean): void {
    const at = this.now().getTime();
    this.probes = [
      ...this.probes.filter(p => at - p.at < PROBE_WINDOW_MS),
      { at, found },
    ];
  }

  /** False when 404s pile up with no installation found in the window. */
  removalAllowed(): boolean {
    const at = this.now().getTime();
    const recent = this.probes.filter(p => at - p.at < PROBE_WINDOW_MS);
    const missing = recent.filter(p => !p.found).length;
    return !(missing >= NOT_FOUND_BRAKE && recent.every(p => !p.found));
  }
}

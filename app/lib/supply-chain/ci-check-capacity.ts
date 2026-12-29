import { intEnv } from '@/lib/config/int-env';

/**
 * How many `POST /api/ci/check` runs one instance does at the same time (ADR-0023, PTL-4).
 *
 * A check of a large lockfile holds a database connection for seconds, and the connection pool is shared with the rest
 * of the application. A burst of pipelines must not drain it, so a run beyond the limit is refused at once (429 with
 * `Retry-After`) instead of waiting for a connection. The count lives in this process: with several instances the
 * limit is per instance (set CI_CHECK_MAX_CONCURRENCY = floor(database budget / instances) before scaling out).
 *
 * One team may take at most half of the slots (at least one), so that one team's pipelines cannot starve the others.
 */
export const DEFAULT_CI_CHECK_MAX_CONCURRENCY = 4;
/**
 * Seconds a refused client is told to wait. A check of 2,000 components takes about 0.2 s and one of 20,000 about
 * 3 s (measured on the OSV mirror, ADR-0023 section 7), so 5 s lets a slot free up without a thundering herd.
 */
export const CI_CHECK_RETRY_AFTER_SECONDS = 5;

/** `CI_CHECK_MAX_CONCURRENCY`; anything that is not a positive integer falls back to the default (warned once). */
export function ciCheckMaxConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return intEnv(
    {
      name: 'CI_CHECK_MAX_CONCURRENCY',
      min: 1,
      fallback: DEFAULT_CI_CHECK_MAX_CONCURRENCY,
    },
    env
  );
}

/**
 * A warning when the CI check slots could take more than half of the database connection pool, or null.
 *
 * The two limits are related, not each bounded: a check holds a connection for its transaction and may briefly take a
 * second one, so `max` checks at once can hold up to `2 * max` connections. Leaving half of the pool to the rest of
 * the API keeps a burst of pipelines from starving it. Neither value is in the message (only the names), and nothing is
 * clamped: the operator decides.
 */
export function ciCheckPoolProblem(max: number, pool: number): string | null {
  if (max * 2 <= pool) return null;
  return 'CI_CHECK_MAX_CONCURRENCY is more than half of the database connection pool (DATABASE_CONNECTION_LIMIT): a burst of CI checks can take the connections the rest of the API needs. Keep CI_CHECK_MAX_CONCURRENCY at most half of DATABASE_CONNECTION_LIMIT.';
}

/** Slots one team may hold at once. */
export function ciCheckTeamLimit(max: number): number {
  return Math.max(1, Math.floor(max / 2));
}

let inFlight = 0;
const perTeam = new Map<string, number>();

/**
 * Takes a slot for `teamId`, or returns null when every slot is taken or the team already holds its share. The caller
 * must call the returned function exactly once (calling it again does nothing), in a `finally`.
 */
export function tryAcquireCiCheckSlot(
  teamId: string,
  max: number = ciCheckMaxConcurrency()
): (() => void) | null {
  if (inFlight >= max) return null;
  const held = perTeam.get(teamId) ?? 0;
  if (held >= ciCheckTeamLimit(max)) return null;
  inFlight++;
  perTeam.set(teamId, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlight--;
    const left = (perTeam.get(teamId) ?? 1) - 1;
    if (left <= 0) perTeam.delete(teamId);
    else perTeam.set(teamId, left);
  };
}

/** For tests: slots in use now. */
export function ciCheckInFlight(): number {
  return inFlight;
}

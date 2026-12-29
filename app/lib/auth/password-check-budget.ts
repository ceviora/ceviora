import { readIntEnv } from '../../../lib/config/int-env';

/**
 * A limit on the bcrypt comparisons of login that run at the same time in this process.
 *
 * A comparison (cost 12, about 215 ms) runs in a worker thread (password-thread-pool.ts), not on the event loop. A login
 * is answered before any credential is known, so without a limit a flood of requests (each from a new address) turns
 * the threads into a bcrypt queue that every login waits behind, and keeps the CPUs busy. The limit counts the comparisons in flight, for an account that exists and for one that
 * does not alike. A request that finds it full is refused at once (the caller answers 503 + Retry-After) and never
 * starts a comparison; it is not queued: a queue holds the socket, the body and a timer for each waiting request, grows
 * with the flood, and makes the wait of a real user as long as the queue. A refusal costs nothing and tells a client
 * to come back.
 *
 * Why a limit at all, and why 8 in the code: the comparisons share the CPUs of the threads (`PASSWORD_HASH_THREADS`,
 * which follows the CPU count), so more in flight does not finish more per second, it only makes each one wait. (Before
 * the threads, 2026-12-11, every comparison in flight also stalled the event loop for about 100 ms per turn.) The code
 * default stays 8 only because the existing integration test of login
 * (`login-password-race.db.test.ts`) holds up to 7 comparisons of one account in flight at once, and a lower default
 * would refuse them. The compose files of the production-like setups set 4 (`LOGIN_PASSWORD_CHECK_CONCURRENCY`).
 * A real login rate (a few a second at most, and a comparison takes its place only for its own 215 ms) fits either.
 * `LOGIN_PASSWORD_CHECK_CONCURRENCY` (1 to 64) changes it; a value that is not a whole number in that range is ignored
 * (and logged at start: `passwordCheckConcurrencyProblem`).
 *
 * The count is per process (the custom server is one process; a second replica has its own).
 */

export const DEFAULT_PASSWORD_CHECK_CONCURRENCY = 8;
export const MAX_PASSWORD_CHECK_CONCURRENCY = 64;

const CONCURRENCY_SPEC = {
  name: 'LOGIN_PASSWORD_CHECK_CONCURRENCY',
  min: 1,
  max: MAX_PASSWORD_CHECK_CONCURRENCY,
  fallback: DEFAULT_PASSWORD_CHECK_CONCURRENCY,
} as const;

/** The limit set by the environment, or the default when it is unset, empty or not a whole number from 1 to 64. */
export function passwordCheckConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return readIntEnv(CONCURRENCY_SPEC, env).value;
}

/**
 * Why `LOGIN_PASSWORD_CHECK_CONCURRENCY` is unusable (set, but not a whole number from 1 to 64), or null (unset, empty
 * or valid). The default is used for an unusable value.
 */
export function passwordCheckConcurrencyProblem(
  raw: string | undefined
): string | null {
  return readIntEnv(CONCURRENCY_SPEC, {
    [CONCURRENCY_SPEC.name]: raw,
  }).problem;
}

// On globalThis: route bundles are separate module instances, and one count must cover them all
const STATE_KEY = Symbol.for('ceviora.passwordCheckBudget');
type BudgetState = { inFlight: number };
const state = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  inFlight: 0,
}) as BudgetState;

/** The comparisons in flight now (read by the tests; nothing in the server needs it). */
export function passwordChecksInFlight(): number {
  return state.inFlight;
}

/** True when no comparison can start now. Takes no place: it is for refusing a request before it uses anything else. */
export function passwordCheckBudgetFull(): boolean {
  return state.inFlight >= passwordCheckConcurrency();
}

export type BudgetResult<T> =
  { admitted: true; value: T } | { admitted: false };

/**
 * Run `check` when there is room, and give the room back when it settles (also when it throws, and the error goes on).
 * When the budget is full, `check` is not called.
 */
export async function withPasswordCheckBudget<T>(
  check: () => Promise<T>
): Promise<BudgetResult<T>> {
  if (passwordCheckBudgetFull()) return { admitted: false };
  state.inFlight++;
  try {
    return { admitted: true, value: await check() };
  } finally {
    state.inFlight--;
  }
}

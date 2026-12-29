import { readIntEnv } from '../../../lib/config/int-env';

/**
 * A limit on the password changes that run their bcrypt at the same time in this process (ADR-0027 section 3).
 *
 * A password change is behind a session, not a login, so the login budget (password-check-budget.ts) does not count it,
 * but it shares the bcrypt threads with the login. Without its own limit a signed-in user could fill the pool's queue
 * with changes and make the logins wait or be refused. A change that finds the limit full is refused at once (503 +
 * Retry-After, no thread is asked, no failed attempt is counted). `PASSWORD_CHANGE_CONCURRENCY` (1 to 16, default 2).
 * One user also has one change at a time: a second change by the same user, while the first runs, is refused before it
 * takes a place of the limit above, so one signed-in user cannot hold every place. The count is per process.
 */

export const DEFAULT_PASSWORD_CHANGE_CONCURRENCY = 2;

const SPEC = {
  name: 'PASSWORD_CHANGE_CONCURRENCY',
  min: 1,
  max: 16,
  fallback: DEFAULT_PASSWORD_CHANGE_CONCURRENCY,
} as const;

// On globalThis: route bundles are separate module instances, and one count must cover them all
const STATE_KEY = Symbol.for('ceviora.passwordChangeBudget');
type BudgetState = { inFlight: number; users: Set<string> };
const state = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  inFlight: 0,
  users: new Set<string>(),
}) as BudgetState;

/** The limit set by the environment, or the default when it is unset, empty or not a whole number from 1 to 16. */
export function passwordChangeConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return readIntEnv(SPEC, env).value;
}

/** Why `PASSWORD_CHANGE_CONCURRENCY` is unusable (set, but not a whole number from 1 to 16), or null. Logged at start. */
export function passwordChangeConcurrencyProblem(
  raw: string | undefined
): string | null {
  return readIntEnv(SPEC, { [SPEC.name]: raw }).problem;
}

/** The changes in flight now (read by the tests). */
export function passwordChangesInFlight(): number {
  return state.inFlight;
}

export type ChangeBudgetResult<T> =
  | { admitted: true; value: T }
  | { admitted: false; reason: 'budget-full' | 'user-busy' };

/**
 * Run `change` for the user when there is room (this user has no change running, and the limit of the process is not
 * full), and give the room back when it settles (also when it throws).
 */
export async function withPasswordChangeBudget<T>(
  userId: string,
  change: () => Promise<T>
): Promise<ChangeBudgetResult<T>> {
  if (state.users.has(userId)) return { admitted: false, reason: 'user-busy' };
  if (state.inFlight >= passwordChangeConcurrency()) {
    return { admitted: false, reason: 'budget-full' };
  }
  state.users.add(userId);
  state.inFlight++;
  try {
    return { admitted: true, value: await change() };
  } finally {
    state.inFlight--;
    state.users.delete(userId);
  }
}

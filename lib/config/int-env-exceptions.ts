/**
 * Not production code: the list of exceptions for the scan in tests/unit/config/int-env-single-reader.test.ts.
 *
 * A whole-number setting is read with `intEnv` / `readIntEnv` (lib/config/int-env.ts). The scan refuses a second
 * reader in application code, in two shapes: a number parsed straight from the environment (`direct`), and a file
 * that holds both a digits-only pattern and an environment read (`two-step`: trim, test the pattern, convert). A file
 * on this list is let through for what its entry names: the number of direct reads it has (not "any number") and
 * how many two-step patterns it has. Each entry says why in one line.
 *
 * An entry with no direct reads and no two-step reading is not matched by the scan today (the file reads its value in
 * another form); it is kept so that the reason is on record, and it is checked only for existing.
 *
 * Do not add an entry to make a failing scan pass. When the two-step scan catches a file whose digits-only pattern has
 * nothing to do with an environment setting, change how that file is written. Adding an entry needs the approval of
 * the TPA: PERMANENT is pinned by one line of the test, so adding to it edits that line.
 *
 * The list is kept here, outside tests/, so that moving a reader (and taking its file off the list) does not edit an
 * existing test. PENDING only gets shorter: the test pins its largest allowed form on one line, so it can shrink
 * without a change of the test, and adding to it edits that line. An entry that the scan no longer finds is itself
 * a failure of the test.
 */

export interface IntEnvException {
  readonly file: string;
  /** How many direct reads (parseInt / Number / unary plus of the environment) the file has. */
  readonly direct: number;
  /** How many digits-only patterns a file that also reads the environment has (two-step readers); 0 when it is not one. */
  readonly twoStep: number;
  /** Why the file is let through (one line). */
  readonly reason: string;
}

/** To be moved to the common reader: tracked (PR-H). The last two were moved on 2026-12-06 (chore/dev-env-honest). */
export const PENDING: readonly IntEnvException[] = [];

/** Not to be moved: the rule of the common reader is the wrong one for them. */
export const PERMANENT: readonly IntEnvException[] = [
  {
    file: 'app/lib/supply-chain/notify-queue.ts',
    direct: 1,
    twoStep: 0,
    reason:
      'a backoff override that is read only when NODE_ENV is test, not a setting of an operator',
  },
  {
    file: 'lib/config/redis.config.ts',
    direct: 0,
    twoStep: 0,
    reason:
      'resolving the connection target is fail-closed: an invalid value throws, where the common reader falls back',
  },
  {
    file: 'app/lib/audit/retention.ts',
    direct: 0,
    twoStep: 1,
    reason:
      'a retention period is rounded to the nearest limit and a negative number is accepted (own tests)',
  },
  {
    file: 'app/api/_lib/auth/session-store.ts',
    direct: 0,
    twoStep: 0,
    reason:
      'REFRESH_TOKEN_EXPIRES_IN is a duration with a unit (30d, 12h), not a whole number',
  },
];

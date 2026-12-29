/**
 * What the operator's commands that change accounts share (scripts/user-role.ts, scripts/user-create.ts): who runs them,
 * what they say about the database they act on, and when an --apply is refused.
 */
import { hostname, userInfo } from 'node:os';
// (reads DATABASE_URL when it is loaded: import this module before lib/load-env)
import { explicitDatabaseUrl, planRun } from './cleanup-runner';
import { describeTarget as hostAndName } from './db-target';
import { errorCode, errorName } from '../../app/lib/monitoring/error-code';

export { explicitDatabaseUrl };

/** The OS user who runs the command, for the audit row (`userInfo` throws when the uid has no passwd entry). */
export const operatorUser = (read: () => { username: string } = userInfo) => {
  try {
    return read().username;
  } catch {
    return 'unknown';
  }
};

/**
 * What the CLI prints about the database (host and name only, no credentials). `unknown (...)` when it is not set, is
 * not a URL, names no database, or cannot be read unambiguously (a password with a `/`, `?` or `#` in it, a `host` / `port`
 * parameter).
 */
export function describeTarget(url: string | undefined): string {
  if (!url) return 'unknown (DATABASE_URL is not set)';
  try {
    new URL(url);
  } catch {
    return 'unknown (DATABASE_URL is not a URL)';
  }
  return (
    hostAndName(url) ??
    'unknown (DATABASE_URL cannot be read unambiguously or names no database)'
  );
}

/** Who runs the command, for the audit row. */
export const currentOperator = () => ({
  user: operatorUser(),
  host: hostname(),
});

/**
 * Why an --apply must not run on this DATABASE_URL (the one the process started with, not one of a .env file); null when
 * it may. A role must not be given somewhere the operator was not shown.
 */
export function targetRefusal(explicitUrl: string | undefined): string | null {
  const missing = planRun(['--apply'], explicitUrl).refusal;
  if (missing) return missing;
  if (!explicitUrl || !hostAndName(explicitUrl))
    return 'the database that DATABASE_URL names cannot be told for certain (see the line above): percent-encode the symbols of the password, and put the host and the port after the @';
  // pg takes the port from PGPORT when the URL has none, and a .env file can set that
  if (!new URL(explicitUrl).port && process.env['PGPORT'])
    return 'DATABASE_URL names no port and PGPORT is set: put the port in DATABASE_URL';
  return null;
}

/** The kind of a failure only: a Prisma message can quote the values of the statement (an address, a hash). */
export function failureOf(error: unknown): string {
  const code = errorCode(error);
  return `${errorName(error)}${code ? ` (${code})` : ''}; check that the database is reachable and its schema is up to date`;
}

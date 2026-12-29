/**
 * Decides whether the test run may connect to a database and TRUNCATE tables (SEC-12).
 * Pure functions (no I/O) so the decision and the wiring are unit-tested.
 *
 * TRUNCATE is allowed only when VITEST_DB_RESET names the very database DATABASE_URL points at (scripts/ci-local.sh
 * creates a database with a unique name per run and passes that name), the host is local, and the URL means to
 * pg exactly what it says: the connection string is read with the same parser pg uses (pg-connection-string), and
 * anything that could redirect the connection (query parameters, PG* variables, a missing port) is refused.
 */
import { createRequire } from 'node:module';

/** Where tests/setup.ts points DATABASE_URL when it is unset: nothing listens there, so nothing can be touched. */
export const UNREACHABLE_DATABASE_URL = 'postgresql://x:x@127.0.0.1:1/none';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
/** Variables libpq / pg read as defaults for a connection: with any of them set, the URL is not the whole truth. */
const PG_ENV_OVERRIDES = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGSERVICE',
] as const;

interface ParsedConnection {
  host?: string | null;
  port?: string | null;
  database?: string | null;
}
type ParseConnectionString = (connectionString: string) => ParsedConnection;

// pg-connection-string is pg's own dependency (not hoisted by pnpm): resolve it from pg so we parse like pg does
let cachedParse: ParseConnectionString | undefined;
function parseConnectionString(connectionString: string): ParsedConnection {
  if (!cachedParse) {
    const here = createRequire(import.meta.url);
    const fromPg = createRequire(here.resolve('pg'));
    cachedParse = (
      fromPg('pg-connection-string') as { parse: ParseConnectionString }
    ).parse;
  }
  return cachedParse(connectionString);
}

export type DbResetDecision =
  | { connect: false; reset: false; reason: string }
  | { connect: true; reset: false; reason: string }
  | { connect: true; reset: true; reason: string };

export interface DbResetEnv {
  DATABASE_URL?: string | undefined;
  /** The name of the database that may be reset (not a flag): must equal the database in DATABASE_URL. */
  VITEST_DB_RESET?: string | undefined;
  PGHOST?: string | undefined;
  PGHOSTADDR?: string | undefined;
  PGPORT?: string | undefined;
  PGDATABASE?: string | undefined;
  PGSERVICE?: string | undefined;
}

const refuse = (reason: string): DbResetDecision => ({
  connect: true,
  reset: false,
  reason,
});

export function decideDbReset(env: DbResetEnv): DbResetDecision {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    return {
      connect: false,
      reset: false,
      reason:
        'DATABASE_URL is not set: DB-less mode (no connection, no TRUNCATE)',
    };
  }
  const target = env.VITEST_DB_RESET?.trim();
  if (!target) return refuse('VITEST_DB_RESET is not set: no TRUNCATE');

  const overridden = PG_ENV_OVERRIDES.filter(name => env[name]);
  if (overridden.length > 0)
    return refuse(
      `${overridden.join(', ')} is set and could redirect the connection: refusing to TRUNCATE`
    );
  if (!/^postgres(ql)?:\/\//i.test(url))
    return refuse(
      'DATABASE_URL is not a postgres:// or postgresql:// URL: refusing to TRUNCATE'
    );

  let search: string;
  let parsed: ParsedConnection;
  try {
    search = new URL(url).search;
    parsed = parseConnectionString(url);
  } catch {
    return refuse('DATABASE_URL cannot be parsed: refusing to TRUNCATE');
  }
  // ?host= / ?port= / ?dbname= / ?options= ... can override the authority and path: none are accepted
  if (search)
    return refuse('DATABASE_URL has query parameters: refusing to TRUNCATE');
  if (!parsed.port)
    return refuse('DATABASE_URL has no explicit port: refusing to TRUNCATE');
  if (!parsed.host || !LOCAL_HOSTS.has(parsed.host.toLowerCase()))
    return refuse('host is not local: refusing to TRUNCATE');
  if (parsed.database !== target)
    return refuse(
      'database name is not the one named by VITEST_DB_RESET: refusing to TRUNCATE'
    );
  return {
    connect: true,
    reset: true,
    reason: 'database named by VITEST_DB_RESET',
  };
}

/** Real table names (@@map in prisma/schema.prisma, snake_case). */
export const RESET_TABLES = ['security_news', 'users'] as const;

export const truncateStatements = (): string[] =>
  RESET_TABLES.map(table => `TRUNCATE TABLE "${table}" CASCADE`);

/**
 * What the run does with the decision: TRUNCATE every table through `exec` when (and only when) reset is allowed.
 * A table that does not exist yet is skipped. Returns the statements that ran.
 */
export async function runDbReset(
  decision: DbResetDecision,
  exec: (sql: string) => Promise<unknown>
): Promise<string[]> {
  if (!decision.reset) return [];
  const ran: string[] = [];
  for (const sql of truncateStatements()) {
    try {
      await exec(sql);
      ran.push(sql);
    } catch {
      // table might not exist, ignore
    }
  }
  return ran;
}

/**
 * Environment for the test run: without DATABASE_URL it is pointed at an unreachable address, so code that reads it
 * at import time cannot hit a real database.
 */
export function resolveDatabaseUrl(env: DbResetEnv): string {
  return env.DATABASE_URL?.trim() ? env.DATABASE_URL : UNREACHABLE_DATABASE_URL;
}

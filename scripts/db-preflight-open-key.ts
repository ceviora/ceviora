/**
 * Before `migrate` (`prisma db push`): refuses to go on when `project_findings` has rows and the partial index
 * `project_findings_open_key` is missing or INVALID. `db push` would build it with a plain CREATE INDEX, which blocks
 * writes to the table while it is built; on a database with rows it is built by hand first, CONCURRENTLY
 * (docs/docker.md). Read only; it changes nothing. An index of that name with another definition fails too.
 *
 *   DATABASE_URL=<the database> pnpm db:preflight        # exit 0: ok to run migrate, exit 1: build the index first
 *
 * Run from a checkout (the production `migrate` image carries only the prisma CLI and the schema, not scripts/), with
 * DATABASE_URL pointing at the database that `migrate` is about to push to. DATABASE_URL must be in the environment
 * before the script starts: a value that only a .env file supplies is refused (exit 1, before any connection), as
 * `--apply` of the cleanup scripts does, because it may be a different database from the one you mean. The output holds the host and database
 * name and a verdict only.
 */
import { explicitDatabaseUrl, runCleanup } from './lib/cleanup-runner';
import type { PrismaClient } from '../lib/generated/prisma/client';

export const OPEN_KEY_INDEX = 'project_findings_open_key';

/** What `schema.prisma` makes of the index (`pg_get_indexdef`): a plain btree over the unique key, open rows only. */
const EXPECTED_DEFINITION =
  /^CREATE INDEX project_findings_open_key ON \S+ USING btree \("projectId", "advisoryId", ecosystem, name, version\) WHERE \("resolvedAt" IS NULL\)$/;

export class OpenKeyIndexMissingError extends Error {
  constructor(reason: string) {
    super(
      `${reason}: build it first with CREATE INDEX CONCURRENTLY IF NOT EXISTS ${OPEN_KEY_INDEX} (docs/docker.md), then run migrate`
    );
    this.name = 'OpenKeyIndexMissingError';
  }
}

/**
 * What the database holds, read through the search_path of the connection (the table and the index by their names).
 * A database without the table (the first push) has no rows.
 */
export async function readOpenKeyState(
  db: Pick<PrismaClient, '$queryRawUnsafe'>
): Promise<{
  hasRows: boolean;
  indexValid: boolean | null;
  indexDef: string | null;
}> {
  const [table] = await db.$queryRawUnsafe<Array<{ found: boolean }>>(
    `SELECT to_regclass('project_findings') IS NOT NULL AS found`
  );
  if (!table?.found)
    return { hasRows: false, indexValid: null, indexDef: null };
  const rows = await db.$queryRawUnsafe<
    Array<{
      hasRows: boolean;
      indexValid: boolean | null;
      indexDef: string | null;
    }>
  >(
    `SELECT EXISTS (SELECT 1 FROM project_findings) AS "hasRows",
            (SELECT x.indisvalid FROM pg_index x
              WHERE x.indexrelid = to_regclass('${OPEN_KEY_INDEX}')
                AND x.indrelid = to_regclass('project_findings')) AS "indexValid",
            (SELECT pg_get_indexdef(x.indexrelid) FROM pg_index x
              WHERE x.indexrelid = to_regclass('${OPEN_KEY_INDEX}')
                AND x.indrelid = to_regclass('project_findings')) AS "indexDef"`
  );
  return rows[0]!;
}

/** Throws unless a push may go on: an empty table, or the index there and valid. Returns the line to print. */
export async function checkOpenKeyIndex(
  db: Pick<PrismaClient, '$queryRawUnsafe'>
): Promise<string> {
  const { hasRows, indexValid, indexDef } = await readOpenKeyState(db);
  if (!hasRows) return 'project_findings is empty: migrate may run';
  if (indexValid === null)
    throw new OpenKeyIndexMissingError(
      `project_findings has rows and ${OPEN_KEY_INDEX} does not exist`
    );
  if (!indexValid)
    throw new OpenKeyIndexMissingError(
      `${OPEN_KEY_INDEX} is INVALID (a failed CONCURRENTLY build): drop it and build it again`
    );
  if (indexDef === null || !EXPECTED_DEFINITION.test(indexDef))
    throw new OpenKeyIndexMissingError(
      `${OPEN_KEY_INDEX} exists but its definition differs from schema.prisma (a btree over "projectId", "advisoryId", ecosystem, name, version, WHERE "resolvedAt" IS NULL): drop it and build it again`
    );
  return `${OPEN_KEY_INDEX} exists and is valid: migrate may run`;
}

export function main(argv: string[]): Promise<number> {
  if (!explicitDatabaseUrl) {
    console.error(
      'DATABASE_URL must be set in the environment (a .env file alone is not enough: it may be a different database from the one migrate pushes to)'
    );
    return Promise.resolve(1);
  }
  return runCleanup({
    argv,
    failureMessage: 'Checking the partial index of project_findings failed',
    ownErrorName: 'OpenKeyIndexMissingError',
    run: client => checkOpenKeyIndex(client),
  });
}

/* v8 ignore next 2 -- the entry point when run with tsx; main() is what the tests call */
if (process.argv[1]?.endsWith('db-preflight-open-key.ts'))
  void main(process.argv.slice(2)).then(code => process.exit(code));

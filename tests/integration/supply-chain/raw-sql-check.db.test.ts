// @vitest-environment node
/**
 * `scripts/check-raw-sql.mjs` against a real PostgreSQL: every raw SQL statement of the application is planned, and the
 * ones that cannot be planned are exactly those of `scripts/raw-sql-known.json`. The list went stale three times while
 * the script was only run by hand: a change of a statement now fails here, in the change that makes it. When it does,
 * read the output: a wrong column or table is a bug to fix; a fragment that the script cannot plan goes into the list.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/raw-sql-check.db.test.ts
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// The script lists the files with `git grep`: a copy of the tree without a repository cannot run it
const inRepository =
  spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT })
    .status === 0;

describe.skipIf(!url || !inRepository)('the raw SQL of the application', () => {
  it('can be planned against the schema, except for the statements of raw-sql-known.json', () => {
    const run = spawnSync('node', ['scripts/check-raw-sql.mjs'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const report = `${run.stdout}${run.stderr}`
      .split('\n')
      .filter(l => !/^(SKIP|FAIL) /.test(l))
      .join('\n');
    expect(run.status, report).toBe(0);
    expect(run.stdout).toMatch(/raw SQL: \d{3,} statements/);
  }, 90_000);
});

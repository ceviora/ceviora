#!/usr/bin/env node
// Plan every raw SQL statement in the app against a database that has the Prisma schema applied.
//
// Prisma checks its query builder against the schema, but `$queryRaw` / `$executeRaw` / `Prisma.sql` templates are
// only checked by PostgreSQL at run time. Columns of models without @map are camelCase ("completedAt") while the
// tables are snake_case (@@map), so raw SQL drifts easily (42703 column does not exist, 42P01 relation does not
// exist). This script extracts the tagged templates, replaces each `${...}` with NULL (SQL fragment variables of the same file are inlined, see lib/raw-sql-extract.mjs)
// and runs `EXPLAIN` (nothing is
// executed), so unknown tables, columns and functions are reported without touching data. `$*RawUnsafe` calls take a
// plain string and are only counted.
//
// Usage: DATABASE_URL=postgresql://...  pnpm db:check-raw-sql [--json <file>]
//   Use a throwaway database with `prisma db push` applied (never the dev or production database).
//   Exit code: 0 when the statements that fail to plan or are skipped are exactly the ones listed in
//   scripts/raw-sql-known.json (a statement built from fragments that is correct at run time; each entry names the DB
//   tests that run it), 1 on one that is not listed, a listed one that no longer fails, or an entry whose `coveredBy`
//   is missing (see lib/raw-sql-known.mjs). 2 without DATABASE_URL.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { extractStatements } from './lib/raw-sql-extract.mjs';
import { compareKnown } from './lib/raw-sql-known.mjs';

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error(
    'DATABASE_URL is required (a throwaway database with the schema pushed)'
  );
  process.exit(2);
}
const jsonOut = process.argv.includes('--json')
  ? process.argv[process.argv.indexOf('--json') + 1]
  : null;

const files = execFileSync(
  'git',
  [
    'grep',
    '-lE',
    String.raw`\$queryRaw|\$executeRaw|Prisma\.sql`,
    '--',
    'app',
    'lib',
  ],
  {
    encoding: 'utf8',
  }
)
  .split('\n')
  .filter(
    f =>
      /\.tsx?$/.test(f) &&
      !f.includes('__tests__') &&
      !f.startsWith('lib/generated/')
  );

/** Tagged templates with `${...}` replaced by NULL, and SQL fragment variables inlined (see raw-sql-extract.mjs). */
function extract(file) {
  return extractStatements(readFileSync(file, 'utf8')).map(q => ({
    file,
    ...q,
  }));
}

// Read-only session: nothing can be written even if DATABASE_URL points at a real database.
const client = new pg.Client({
  connectionString: url,
  options: '-c default_transaction_read_only=on -c statement_timeout=5000',
});
await client.connect();
const results = [];
for (const q of files.flatMap(extract)) {
  if (!/^\s*(WITH|SELECT|INSERT|UPDATE|DELETE)\b/i.test(q.sql)) {
    results.push({
      ...q,
      status: 'skipped',
      error: 'not a SELECT / DML statement',
    });
    continue;
  }
  try {
    await client.query('BEGIN');
    // The extended protocol rejects multiple statements, so a stray `; COMMIT; ...` cannot run.
    await client.query({ text: `EXPLAIN ${q.sql}`, queryMode: 'extended' });
    results.push({ ...q, status: 'ok' });
  } catch (error) {
    const hint = error.hint ? ` (${error.hint})` : '';
    results.push({
      ...q,
      status: 'failed',
      error: `${error.code ?? ''} ${error.message}${hint}`.trim(),
    });
  } finally {
    await client.query('ROLLBACK');
  }
}
await client.end();

// $queryRawUnsafe / $executeRawUnsafe take a plain string, not a template: they are counted, not checked.
for (const file of files) {
  const count = (
    readFileSync(file, 'utf8').match(/\$(queryRaw|executeRaw)Unsafe\b/g) ?? []
  ).length;
  if (count)
    results.push({
      file,
      line: 0,
      sql: '',
      status: 'skipped',
      error: `${count} *RawUnsafe call(s) not checked`,
    });
}

const failed = results.filter(r => r.status === 'failed');
for (const r of failed) console.log(`FAIL ${r.file}:${r.line} ${r.error}`);
for (const r of results.filter(r => r.status === 'skipped'))
  console.log(`SKIP ${r.file}:${r.line} ${r.error}`);
console.log(
  `raw SQL: ${results.length} statements, ${results.filter(r => r.status === 'ok').length} ok, ${failed.length} failed`
);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));

const knownUrl = new URL('./raw-sql-known.json', import.meta.url);
const known = JSON.parse(readFileSync(knownUrl, 'utf8'));
const repoRoot = new URL('../', import.meta.url);
// The skipped statements are listed too (a statement that starts with a fragment is not planned at all)
const skippedStatements = results.filter(
  r => r.status === 'skipped' && r.sql !== ''
);
const problems = compareKnown([...failed, ...skippedStatements], known, path =>
  existsSync(new URL(path, repoRoot))
);
for (const problem of problems) console.log(problem);
console.log(
  `known statements: ${(known.entries ?? []).reduce((n, e) => n + e.statements.length, 0)} listed, ${problems.length} problem(s)`
);
process.exit(problems.length ? 1 : 0);

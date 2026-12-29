/**
 * The production-like database gives the application a runtime role with DML only (config/postgres/init-db-prod.sql, SEC-6;
 * docs/docker.md). That only works while the application sends no DDL or TRUNCATE: this test reads every raw SQL template
 * of the application (the extraction of `pnpm db:check-raw-sql`) and fails on a statement that starts with one, and on any
 * `$*RawUnsafe` call (a plain string cannot be checked here). A statement that really has to change the schema belongs in
 * the `migrate` service, not in the application.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM script without type declarations
import { extractStatements } from '../../../scripts/lib/raw-sql-extract.mjs';

type Statement = { line: number; sql: string };

const ROOT = join(__dirname, '..', '..', '..');
const SKIP_DIRS = new Set([
  'node_modules',
  '__tests__',
  'generated',
  '.next',
  'dist',
]);

function sources(path: string, out: string[] = []): string[] {
  const st = statSync(join(ROOT, path));
  if (st.isFile()) {
    if (/\.(ts|tsx|mjs|js)$/.test(path) && !/\.test\.tsx?$/.test(path)) {
      out.push(path);
    }
    return out;
  }
  for (const name of readdirSync(join(ROOT, path))) {
    if (!SKIP_DIRS.has(name)) sources(join(path, name), out);
  }
  return out;
}

const files = ['app', 'lib', 'worker.ts', 'server.ts'].flatMap(p => sources(p));
const statementsOf = (f: string): Statement[] =>
  extractStatements(readFileSync(join(ROOT, f), 'utf8'));

const DDL =
  /^\s*(CREATE|ALTER|DROP|TRUNCATE|COPY|GRANT|REVOKE|VACUUM|REINDEX|REFRESH)\b/i;

describe('the application sends no DDL or TRUNCATE (the runtime role has DML only)', () => {
  it('reads the raw SQL of the application', () => {
    expect(files.length).toBeGreaterThan(100);
    // guards against an extraction that silently finds nothing
    expect(files.flatMap(statementsOf).length).toBeGreaterThan(30);
  });

  it('has no raw SQL statement that starts with CREATE / ALTER / DROP / TRUNCATE / COPY / GRANT / REVOKE / VACUUM / REINDEX / REFRESH', () => {
    const offenders = files.flatMap(f =>
      statementsOf(f)
        .filter(s => DDL.test(s.sql))
        .map(s => `${f}:${s.line}`)
    );
    expect(offenders).toEqual([]);
  });

  it('has no $queryRawUnsafe / $executeRawUnsafe call', () => {
    const offenders = files.filter(f =>
      /\$(?:query|execute)RawUnsafe/.test(readFileSync(join(ROOT, f), 'utf8'))
    );
    expect(offenders).toEqual([]);
  });
});

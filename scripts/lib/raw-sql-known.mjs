// The known failures of `scripts/check-raw-sql.mjs` (scripts/raw-sql-known.json).
//
// The check replaces every `${...}` with NULL and plans the statement, so a statement built from `Prisma.sql` fragments
// fails although it is correct at run time, and a fragment (or a statement that starts with a fragment) is skipped as
// "not a SELECT / DML statement". Each such statement is listed in `raw-sql-known.json`: an entry has the file, the
// `statements` ({ sqlHash, code }: a hash of the extracted SQL and the SQLSTATE, or SKIP for a skipped one; never a line
// number), the reason, and `coveredBy`: the DB tests (that exist) which run the real query.
// The check passes when the failing and skipped statements are exactly the listed ones, and fails on
//   - a statement that is not listed (a new one, or a listed one whose SQL changed: its hash no longer matches),
//   - a listed statement that does not fail or skip any more (the entry must be removed),
//   - a statement that occurs more often than listed (`count`, default 1; the same SQL written in two places),
//   - an entry without a `coveredBy`, or whose `coveredBy` is not a tests/**/*.db.test.ts path or does not exist, or a
//     statement listed twice.
import { createHash } from 'node:crypto';

/** Hash of the extracted SQL with whitespace collapsed, so that re-indenting a statement does not change it. */
export function sqlHash(sql) {
  return createHash('sha256')
    .update(sql.replace(/\s+/g, ' ').trim())
    .digest('hex')
    .slice(0, 16);
}

/** The SQLSTATE at the start of a failure message (`42601 syntax error ...`), SKIP for a skipped statement, or ''. */
export function errorCode(message) {
  if (/^not a SELECT \/ DML statement/.test(message ?? '')) return 'SKIP';
  return /^[0-9A-Z]{5}\b/.exec(message ?? '')?.[0] ?? '';
}

const id = (file, hash, code) => `${file}\u0000${hash}\u0000${code}`;
/** A DB test of the repository: under tests/, a `.db.test.ts` file, no `..` (a path outside tests/ proves nothing). */
const COVER_PATH = /^tests\/[\w./-]+\.db\.test\.ts$/;
const statementsOf = e => (Array.isArray(e.statements) ? e.statements : []);
/** How many times the statement occurs in the file (`count`, default 1: the same SQL may be written twice). */
const countOf = st =>
  Number.isInteger(st.count) && st.count > 0 ? st.count : 1;

/** Problems of the `coveredBy` of one entry. */
function coverProblems(e, exists) {
  const covered = Array.isArray(e.coveredBy) ? e.coveredBy : [];
  const problems =
    covered.length === 0 ? [`NOCOVER ${e.file}: coveredBy is empty`] : [];
  for (const path of covered) {
    if (
      typeof path !== 'string' ||
      !COVER_PATH.test(path) ||
      path.includes('..')
    )
      problems.push(
        `NOCOVER ${e.file}: coveredBy ${path} is not a tests/**/*.db.test.ts path`
      );
    else if (!exists(path))
      problems.push(`NOCOVER ${e.file}: coveredBy ${path} does not exist`);
  }
  return problems;
}

/** Problems of the entries themselves (reason, coveredBy, duplicates); `listed` maps each statement to its count. */
function entryProblems(entries, exists, listed) {
  const problems = [];
  for (const e of entries) {
    if (typeof e.reason !== 'string' || e.reason.trim() === '')
      problems.push(`NOREASON ${e.file}: no reason`);
    problems.push(...coverProblems(e, exists));
    for (const st of statementsOf(e)) {
      const key = id(e.file, st.sqlHash, st.code);
      if (listed.has(key))
        problems.push(`DUPLICATE ${e.file} ${st.sqlHash} ${st.code}`);
      listed.set(key, countOf(st));
    }
  }
  return problems;
}

/** Counts the statements by key, and reports the ones beyond what is listed. */
function newProblems(statements, listed, seen) {
  const problems = [];
  for (const f of statements) {
    const hash = sqlHash(f.sql);
    const key = id(f.file, hash, errorCode(f.error));
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > (listed.get(key) ?? 0)) {
      const times = listed.has(key)
        ? ` (listed ${listed.get(key)} time(s))`
        : '';
      problems.push(
        `NEW ${f.file}:${f.line} ${f.error} (sqlHash ${hash}): not in raw-sql-known.json${times}`
      );
    }
  }
  return problems;
}

/** The listed statements that occur less often than listed. */
function fixedProblems(entries, seen) {
  const problems = [];
  for (const e of entries)
    for (const st of statementsOf(e)) {
      const found = seen.get(id(e.file, st.sqlHash, st.code)) ?? 0;
      if (found < countOf(st))
        problems.push(
          `FIXED ${e.file} ${st.sqlHash} ${st.code}: found ${found} of ${countOf(st)}; remove it or lower its count in raw-sql-known.json`
        );
    }
  return problems;
}

/**
 * @param {Array<{file:string,line:number,sql:string,error:string}>} statements the statements that failed to plan or were skipped
 * @param {{entries?: Array<{file:string,reason:string,coveredBy:string[],statements:Array<{sqlHash:string,code:string,count?:number}>}>}} known
 * @param {(path:string)=>boolean} exists whether a repository file exists
 * @returns {string[]} one line per problem; empty when the check passes
 */
export function compareKnown(statements, known, exists) {
  const entries = Array.isArray(known?.entries) ? known.entries : [];
  const listed = new Map();
  const seen = new Map();
  return [
    ...entryProblems(entries, exists, listed),
    ...newProblems(statements, listed, seen),
    ...fixedProblems(entries, seen),
  ];
}

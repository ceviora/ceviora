import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM script without type declarations
import {
  compareKnown,
  errorCode,
  sqlHash,
} from '../../../scripts/lib/raw-sql-known.mjs';

const SQL = 'SELECT 1 FROM t WHERE a = NULL AND NULL';
const failure = {
  file: 'app/a.ts',
  line: 10,
  sql: SQL,
  error: '42601 syntax error at or near "NULL"',
};
const entry = {
  file: 'app/a.ts',
  reason: 'a Prisma.sql fragment became NULL',
  coveredBy: ['tests/integration/a.db.test.ts'],
  statements: [{ sqlHash: sqlHash(SQL), code: '42601' }],
};
const exists = () => true;
const kind = (problems: string[]) => problems.map(p => p.split(' ')[0]);

describe('compareKnown', () => {
  it('passes when the statements are exactly the listed ones', () => {
    expect(compareKnown([failure], { entries: [entry] }, exists)).toEqual([]);
    expect(compareKnown([], { entries: [] }, exists)).toEqual([]);
  });

  it('does not depend on the line number', () => {
    expect(
      compareKnown([{ ...failure, line: 999 }], { entries: [entry] }, exists)
    ).toEqual([]);
  });

  it('fails on a failure that is not listed', () => {
    const problems = compareKnown(
      [failure, { ...failure, file: 'app/b.ts', line: 3 }],
      { entries: [entry] },
      exists
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^NEW app\/b\.ts:3 /);
  });

  it('fails on a listed statement whose SQL changed, and on a different error code', () => {
    expect(
      kind(
        compareKnown(
          [{ ...failure, sql: `${SQL} OR NULL` }],
          { entries: [entry] },
          exists
        )
      )
    ).toEqual(['NEW', 'FIXED']);
    expect(
      kind(
        compareKnown(
          [{ ...failure, error: '42P01 relation "x" does not exist' }],
          { entries: [entry] },
          exists
        )
      )
    ).toEqual(['NEW', 'FIXED']);
  });

  it('lists a skipped statement as SKIP, and fails on a new one', () => {
    const skipped = {
      file: 'app/c.ts',
      line: 1,
      sql: 'NULL UNION ALL NULL',
      error: 'not a SELECT / DML statement',
    };
    const listed = {
      ...entry,
      file: 'app/c.ts',
      statements: [{ sqlHash: sqlHash(skipped.sql), code: 'SKIP' }],
    };
    expect(compareKnown([skipped], { entries: [listed] }, exists)).toEqual([]);
    expect(kind(compareKnown([skipped], { entries: [] }, exists))).toEqual([
      'NEW',
    ]);
  });

  it('fails on a listed entry that does not fail any more', () => {
    const problems = compareKnown([], { entries: [entry] }, exists);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^FIXED app\/a\.ts /);
  });

  it('fails on an entry without coveredBy, with a missing file, or without a reason', () => {
    const none = compareKnown(
      [failure],
      { entries: [{ ...entry, coveredBy: [] }] },
      exists
    );
    expect(none[0]).toMatch(/^NOCOVER .*coveredBy is empty/);
    const missing = compareKnown([failure], { entries: [entry] }, () => false);
    expect(missing[0]).toMatch(/^NOCOVER .*a\.db\.test\.ts does not exist/);
    const noReason = compareKnown(
      [failure],
      { entries: [{ ...entry, reason: ' ' }] },
      exists
    );
    expect(noReason[0]).toMatch(/^NOREASON /);
  });

  it('fails on a statement listed twice', () => {
    expect(
      kind(compareKnown([failure], { entries: [entry, entry] }, exists))
    ).toEqual(['DUPLICATE']);
  });

  it('treats a missing or malformed list as empty', () => {
    expect(compareKnown([failure], {}, exists)).toHaveLength(1);
    expect(compareKnown([failure], null, exists)).toHaveLength(1);
  });
});

describe('compareKnown: counts and coveredBy paths', () => {
  it('fails when the same SQL is written in a second place of the file', () => {
    const problems = compareKnown(
      [failure, { ...failure, line: 50 }],
      { entries: [entry] },
      exists
    );
    expect(kind(problems)).toEqual(['NEW']);
    expect(problems[0]).toMatch(/^NEW app\/a\.ts:50 .*listed 1 time/);
  });

  it('passes with a count, and fails when fewer occur than listed', () => {
    const counted = {
      ...entry,
      statements: [{ ...entry.statements[0], count: 2 }],
    };
    const two = [failure, { ...failure, line: 50 }];
    expect(compareKnown(two, { entries: [counted] }, exists)).toEqual([]);
    expect(
      kind(compareKnown([failure], { entries: [counted] }, exists))
    ).toEqual(['FIXED']);
    expect(
      kind(
        compareKnown(
          [...two, { ...failure, line: 60 }],
          { entries: [counted] },
          exists
        )
      )
    ).toEqual(['NEW']);
  });

  it.each([
    'package.json',
    'tests',
    '../x.db.test.ts',
    'tests/../package.json',
    'tests/integration/a.test.ts',
    '/etc/passwd',
  ])('does not accept %s as coveredBy, even when the file exists', path => {
    const problems = compareKnown(
      [failure],
      { entries: [{ ...entry, coveredBy: [path] }] },
      exists
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^NOCOVER .*is not a tests\/\*\*\/\*\.db\.test\.ts path/
    );
  });
});

describe('sqlHash and errorCode', () => {
  it('ignores whitespace, and a change of the SQL changes the hash', () => {
    expect(sqlHash('SELECT  1\n  FROM t')).toBe(sqlHash('SELECT 1 FROM t'));
    expect(sqlHash('SELECT 1 FROM t')).not.toBe(sqlHash('SELECT 2 FROM t'));
    expect(sqlHash('x')).toMatch(/^[0-9a-f]{16}$/);
  });
  it('reads the SQLSTATE at the start of the message', () => {
    expect(errorCode('42601 syntax error')).toBe('42601');
    expect(errorCode('not a SELECT / DML statement')).toBe('SKIP');
    expect(errorCode('')).toBe('');
    expect(errorCode('connection refused')).toBe('');
  });
});

describe('scripts/raw-sql-known.json', () => {
  const root = join(__dirname, '..', '..', '..');
  const known = JSON.parse(
    readFileSync(join(root, 'scripts', 'raw-sql-known.json'), 'utf8')
  );

  it('names a real DB test for every entry, with a reason, well-formed statements and no duplicate', () => {
    expect(known.entries.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const e of known.entries) {
      expect(e.reason.trim()).not.toBe('');
      expect(existsSync(join(root, e.file))).toBe(true);
      expect(e.coveredBy.length).toBeGreaterThan(0);
      for (const t of e.coveredBy) {
        expect(t).toMatch(/^tests\/integration\/.*\.db\.test\.ts$/);
        expect(existsSync(join(root, t))).toBe(true);
      }
      expect(e.statements.length).toBeGreaterThan(0);
      for (const st of e.statements) {
        expect(st.sqlHash).toMatch(/^[0-9a-f]{16}$/);
        expect(['42601', '42P01', 'SKIP']).toContain(st.code);
        const key = `${e.file} ${st.sqlHash} ${st.code}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
  });
});

import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM script without type declarations
import { extractStatements } from '../../../scripts/lib/raw-sql-extract.mjs';

type Statement = { line: number; sql: string };
const sqlOf = (src: string): string[] =>
  (extractStatements(src) as Statement[]).map(s => s.sql.replace(/\s+/g, ' '));

describe('raw SQL extraction for check-raw-sql', () => {
  it('replaces values with NULL', () => {
    const src = 'db.$queryRaw`SELECT 1 FROM t WHERE id = ${id}`;\n';
    expect(sqlOf(src)).toEqual(['SELECT 1 FROM t WHERE id = NULL']);
  });

  it('inlines a fragment variable and an empty fragment', () => {
    const src = [
      'const unread = onlyUnread ? Prisma.sql`AND n."readAt" IS NULL` : Prisma.empty;',
      'const none = Prisma.empty;',
      'db.$queryRaw`SELECT 1 FROM n WHERE n.id = ${id} ${unread} ${none}`;',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe(
      'SELECT 1 FROM n WHERE n.id = NULL AND n."readAt" IS NULL'
    );
  });

  it('inlines the first Prisma.sql of `cond ? Prisma.empty : Prisma.sql`', () => {
    const src = [
      'const after = cursor ? Prisma.empty : Prisma.sql`AND x > ${cursor}`;',
      'db.$queryRaw`SELECT 1 FROM t WHERE TRUE ${after}`;',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe('SELECT 1 FROM t WHERE TRUE AND x > NULL');
  });

  it('keeps NULL when the same name is declared twice (no wrong fragment can hide an error)', () => {
    const src = [
      'function a() { const filter = Prisma.sql`AND n."readAtX" IS NULL`;',
      '  return db.$queryRaw`SELECT 1 FROM n WHERE TRUE ${filter}`; }',
      'function b() { const filter = Prisma.sql`AND n."readAt" IS NULL`;',
      '  return db.$queryRaw`SELECT 1 FROM n WHERE TRUE ${filter}`; }',
      '',
    ].join('\n');
    const statements = sqlOf(src).filter(s => s.startsWith('SELECT'));
    expect(statements).toEqual([
      'SELECT 1 FROM n WHERE TRUE NULL',
      'SELECT 1 FROM n WHERE TRUE NULL',
    ]);
  });

  it('keeps NULL when the name is also a function parameter', () => {
    const src = [
      'const limit = Prisma.sql`LIMIT 10`;',
      'function list(id: string, limit: number) {',
      '  return db.$queryRaw`SELECT 1 FROM t WHERE n = ${limit}`;',
      '}',
      'const run = (limit) => limit;',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe('SELECT 1 FROM t WHERE n = NULL');
  });

  it('does not treat a property of a parameter type as a parameter', () => {
    const src = [
      'function list(db: Db, opts: { limit: number; after: { id: string } | null }) {',
      '  const after = opts.after ? Prisma.sql`AND id < ${opts.after.id}` : Prisma.empty;',
      '  return db.$queryRaw`SELECT 1 FROM t WHERE TRUE ${after}`;',
      '}',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe('SELECT 1 FROM t WHERE TRUE AND id < NULL');
  });

  it('treats a destructured parameter as a parameter', () => {
    const src = [
      'const where = Prisma.sql`AND a = 1`;',
      'function list({ where }: { where: unknown }) {',
      '  return db.$queryRaw`SELECT 1 FROM t WHERE TRUE ${where}`;',
      '}',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe('SELECT 1 FROM t WHERE TRUE NULL');
  });

  it('does not take a later statement as the initializer (trailing comment, for loop)', () => {
    const src = [
      'const extra = buildExtra(x); // note',
      'const where = Prisma.sql`AND a = 1`;',
      'for (let i = 0; i < 3; i++) { parts.push(Prisma.sql`AND b = 2`); }',
      'db.$queryRaw`SELECT 1 FROM t WHERE TRUE ${extra} ${i} ${where}`;',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe(
      'SELECT 1 FROM t WHERE TRUE NULL NULL AND a = 1'
    );
  });

  it('keeps a function result as NULL', () => {
    const src = [
      'const visible = buildVisibleRule(db, Prisma.sql`m."userId" = ${userId}`);',
      'db.$queryRaw`SELECT 1 FROM t WHERE TRUE AND ${visible}`;',
      '',
    ].join('\n');
    expect(sqlOf(src).at(-1)).toBe('SELECT 1 FROM t WHERE TRUE AND NULL');
  });

  it('reports the line of each statement', () => {
    const src = '\n\ndb.$executeRaw`DELETE FROM t WHERE id = ${id}`;\n';
    expect((extractStatements(src) as Statement[])[0]?.line).toBe(3);
  });
});

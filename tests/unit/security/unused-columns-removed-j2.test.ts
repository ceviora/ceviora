// @vitest-environment node
/**
 * J2: the columns and tables that no code read or wrote are gone from the Prisma schema, and nothing under prisma/
 * writes them (the type check does not report a key that a Prisma model does not have, so a seed would fail only when run).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';

const schema = readFileSync('prisma/schema.prisma', 'utf8').replace(
  /\/\/.*$/gm,
  ''
);

describe('J2: columns and tables with no reader and no writer are dropped', () => {
  it.each([
    ['User', Prisma.UserScalarFieldEnum, ['avatarUrl', 'timezone', 'language']],
    ['Team', Prisma.TeamScalarFieldEnum, ['settings']],
    [
      'SecurityNews',
      Prisma.SecurityNewsScalarFieldEnum,
      ['severity', 'tags', 'metadata', 'affectedProducts'],
    ],
  ])('%s has none of its dropped fields', (_model, fields, dropped) => {
    expect(Object.keys(fields)).toContain('id');
    for (const name of dropped) expect(Object.keys(fields)).not.toContain(name);
  });

  it('the three tables are gone, and the permissions that RBAC reads stay', () => {
    const models = Object.keys(Prisma.ModelName);
    expect(models).toEqual(
      expect.arrayContaining(['Permission', 'UserPermission'])
    );
    for (const name of ['UserPreferences', 'Role', 'RolePermission'])
      expect(models).not.toContain(name);
    for (const table of ['user_preferences', 'roles', 'role_permissions'])
      expect(schema).not.toContain(`@@map("${table}")`);
  });

  it.each(['seed.ts', 'seed-auth.ts', 'seed-users-fix.ts'])(
    'prisma/%s gives no team a settings and no user a language, timezone or avatarUrl',
    file => {
      const src = readFileSync(`prisma/${file}`, 'utf8');
      const writes = [
        ...src.matchAll(
          /prisma\.(?:team|user)\.(?:upsert|update|create)(?:Many)?(?:AndReturn)?\([\s\S]*?\n {2}\}\);/g
        ),
      ].map(m => m[0]);
      expect(writes.length).toBeGreaterThan(0);
      for (const w of writes)
        expect(w).not.toMatch(/\b(?:settings|language|timezone|avatarUrl)\s*:/);
    }
  );

  it('no other file under prisma/ writes a team or a user', () => {
    const others = readdirSync('prisma').filter(
      f =>
        f.endsWith('.ts') &&
        !['seed.ts', 'seed-auth.ts', 'seed-users-fix.ts'].includes(f)
    );
    expect(
      others.filter(f =>
        /\.(?:team|user)\.(?:upsert|update|create)/.test(
          readFileSync(`prisma/${f}`, 'utf8')
        )
      )
    ).toEqual([]);
  });
});

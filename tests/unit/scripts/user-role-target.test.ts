// @vitest-environment node
/** The database line of `pnpm user:role` (the rule of scripts/lib/db-target.ts). */
import { describe, expect, it } from 'vitest';
import { describeTarget } from '@/scripts/user-role';

describe('user-role describeTarget', () => {
  it.each([
    'postgresql://u:12/secret@h/db',
    'postgresql://user@h:5432/db?host=other',
    'postgresql://user@h:5432/db?port=6432',
    'postgresql://user@h:5432/db#frag',
  ])('is unknown for %s and prints no part of it', url => {
    const out = describeTarget(url);
    expect(out).toMatch(/^unknown/);
    expect(out).not.toContain('secret');
    expect(out).not.toContain('h:5432/db');
    expect(out).not.toContain('u:12');
  });

  it('says so when the URL names no database', () => {
    expect(describeTarget('postgresql://localhost:5432')).toBe(
      'unknown (DATABASE_URL cannot be read unambiguously or names no database)'
    );
  });

  it('keeps the forms the CLI already printed', () => {
    expect(describeTarget('postgresql://u:pw@db.internal:5433/ceviora')).toBe(
      'db.internal:5433/ceviora'
    );
    expect(describeTarget(undefined)).toMatch(/not set/);
    expect(describeTarget('::')).toMatch(/not a URL/);
  });
});

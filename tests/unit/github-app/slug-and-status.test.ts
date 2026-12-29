import { describe, expect, it } from 'vitest';
import {
  SLUG_PREFIX_LENGTH,
  baseSlug,
  uniqueSlug,
} from '@/app/lib/github-app/slug';
import {
  SYNC_STATUS,
  SyncStatusSchema,
} from '@/app/lib/github-app/sync-status';
import { CreateProjectSchema } from '@/app/lib/supply-chain/management';
import { readFileSync } from 'node:fs';

describe('project slug of a repository', () => {
  it('turns owner/repo into owner-repo and satisfies the project slug rule', () => {
    expect(baseSlug('Octo-Org/My_App.js')).toBe('octo-org-my-app-js');
    const slug = baseSlug('Octo-Org/My_App.js');
    expect(CreateProjectSchema.shape.slug.safeParse(slug).success).toBe(true);
  });

  it('is cut to 100 characters without a trailing hyphen', () => {
    const slug = baseSlug(
      `${'a'.repeat(39)}/${'b'.repeat(59)}-${'c'.repeat(40)}`
    );
    expect(slug.length).toBeLessThanOrEqual(100);
    expect(slug.endsWith('-')).toBe(false);
  });

  it('falls back for a name with nothing usable', () => {
    expect(baseSlug('---/---')).toBe('repository');
  });

  it('adds a short suffix when the team already has the slug, within 100 characters', () => {
    expect(uniqueSlug('o/r', new Set())).toBe('o-r');
    expect(uniqueSlug('o/r', new Set(['o-r']))).toBe('o-r-2');
    expect(uniqueSlug('o/r', new Set(['o-r', 'o-r-2']))).toBe('o-r-3');
    const long = `${'a'.repeat(39)}/${'b'.repeat(100)}`;
    const taken = new Set([baseSlug(long)]);
    const slug = uniqueSlug(long, taken);
    expect(slug.length).toBeLessThanOrEqual(100);
    expect(taken.has(slug)).toBe(false);
    expect(CreateProjectSchema.shape.slug.safeParse(slug).success).toBe(true);
  });
});

describe('sync status codes', () => {
  it('is a closed set', () => {
    for (const value of Object.values(SYNC_STATUS))
      expect(SyncStatusSchema.safeParse(value).success).toBe(true);
    expect(SyncStatusSchema.safeParse('ok ').success).toBe(false);
    expect(SyncStatusSchema.safeParse('clean').success).toBe(false);
  });

  it('is the set the schema comment promises', () => {
    const schema = readFileSync('prisma/schema.prisma', 'utf8');
    const comment = /\/\/\/ (pending \| [^.]+)\./.exec(schema)?.[1] ?? '';
    expect(comment.split(' | ').sort()).toEqual(
      [...Object.values(SYNC_STATUS)].sort()
    );
  });
});

describe('slug prefix that finds every clash', () => {
  it('every suffixed slug starts with the first SLUG_PREFIX_LENGTH characters of the base', () => {
    const long = `${'a'.repeat(39)}/${'b'.repeat(100)}`;
    const base = baseSlug(long);
    const taken = new Set<string>([base]);
    for (let i = 0; i < 12; i++) taken.add(uniqueSlug(long, taken));
    for (const slug of taken)
      expect(slug.startsWith(base.slice(0, SLUG_PREFIX_LENGTH))).toBe(true);
    expect(taken.size).toBe(13);
  });
});

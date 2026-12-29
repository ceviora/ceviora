/** Project name and slug of a repository (ADR-0026 section 2). */

const MAX_SLUG = 100;
/** A suffix is at most `-NNNN`: every slug that can clash with a base starts with its first MAX_SLUG - 5 characters. */
export const SLUG_PREFIX_LENGTH = MAX_SLUG - 5;

/** `owner/repo` -> `owner-repo`: lower case, [a-z0-9-] only, no leading / trailing / repeated hyphen, at most 100. */
export function baseSlug(fullName: string): string {
  const slug = fullName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'repository';
}

/**
 * The slug to use given the slugs the team already has (deleted projects keep theirs, and the unique index counts
 * them): the base, or the base with a short suffix (`-2`, `-3`, ...), trimmed so the whole stays within 100.
 */
export function uniqueSlug(
  fullName: string,
  taken: ReadonlySet<string>
): string {
  const base = baseSlug(fullName);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, MAX_SLUG - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error('no free slug');
}

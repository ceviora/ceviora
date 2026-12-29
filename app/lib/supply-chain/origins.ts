/**
 * Where a package comes from (ADR-0033 section 2): the `paths` of a check request, and the names stored for it. For
 * display only: a `paths` that does not hold together is dropped, and the check goes on without it.
 */
import { z } from 'zod';
import type { Component } from './match';

/** The most direct dependencies named for a package (cli/lib/origins.mjs MAX_ORIGINS; a test keeps them equal). */
export const MAX_ORIGINS = 3;

/**
 * The most text the origins of one submission may take in the database. In the request they are positions, so long names
 * would grow it many times over (20,000 packages with 3 origins of 50 characters are 3 MB).
 */
export const MAX_ORIGIN_TEXT = 3 * 1024 * 1024;

/** `originState` of a stored package: 0 not recorded, 1 `origins` is all of them, 2 there are more. */
type OriginState = 0 | 1 | 2;

const position = z.number().int().min(0);
const PathsSchema = z.strictObject({
  via: z.array(
    z
      .array(position)
      .min(2)
      .max(MAX_ORIGINS + 1)
  ),
  more: z.array(position),
});

const ascending = (list: readonly number[]) =>
  list.every((n, i) => i === 0 || n > list[i - 1]!);

/**
 * The rows of a valid `paths` by the position of their package, or null. Valid: rows in the order of their packages,
 * each once; a package that is not direct, from packages that are; `more` only for a package that has a row.
 */
function readPaths(
  paths: unknown,
  components: readonly Component[]
): Map<number, { origins: number[]; more: boolean }> | null {
  // Before the schema walks them: longer lists cannot be valid, and it makes an issue of every wrong element of
  // `more` (a row that is too long it refuses at once)
  const raw = (paths ?? {}) as { via?: unknown; more?: unknown };
  if (
    !Array.isArray(raw.via) ||
    !Array.isArray(raw.more) ||
    raw.via.length > components.length ||
    raw.more.length > raw.via.length
  )
    return null;
  const parsed = PathsSchema.safeParse(paths);
  if (!parsed.success) return null;
  const rows = parsed.data.via.map(([at, ...origins]) => ({
    at: at!,
    origins,
  }));
  const isDirect = (i: number) => components[i]?.direct === true;
  if (
    !ascending(rows.map(r => r.at)) ||
    !ascending(parsed.data.more) ||
    !rows.every(
      r =>
        r.at < components.length &&
        !isDirect(r.at) &&
        ascending(r.origins) &&
        r.origins.every(isDirect)
    )
  )
    return null;
  const more = new Set(parsed.data.more);
  const known = new Map(
    rows.map(r => [r.at, { origins: r.origins, more: more.has(r.at) }])
  );
  return [...more].every(at => known.has(at)) ? known : null;
}

/**
 * The components with where each one comes from, by the names given to them here (the stored ones). Call it before
 * duplicates are merged: the positions are those of the request. `dropped`: there was a `paths`, and it was not valid or
 * its names are too long to store.
 */
export function withOrigins(
  components: readonly Component[],
  paths: unknown
): { components: Component[]; dropped: boolean } {
  const known = paths === undefined ? null : readPaths(paths, components);
  if (known === null)
    return { components: [...components], dropped: paths !== undefined };
  let text = 0;
  for (const { origins } of known.values())
    for (const o of origins) text += components[o]!.name.length;
  if (text > MAX_ORIGIN_TEXT)
    return { components: [...components], dropped: true };
  return {
    dropped: false,
    components: components.map((c, i) => {
      if (c.direct) return c;
      const row = known.get(i);
      return {
        ...c,
        ...originFields(
          (row?.origins ?? []).map(o => components[o]!.name),
          row?.more ?? false
        ),
      };
    }),
  };
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The two stored fields: each name once, in order (two versions of one direct dependency have one name). */
function originFields(
  names: readonly string[],
  more: boolean
): { origins: string[]; originState: OriginState } {
  const unique = [...new Set(names)].sort(byCodePoint);
  return {
    origins: unique.slice(0, MAX_ORIGINS),
    originState: more || unique.length > MAX_ORIGINS ? 2 : 1,
  };
}

/** The origins of two rows of one package. A direct package has none; one that is not recorded says nothing. */
export function mergeOrigins(
  a: Component,
  b: Component
): Pick<Component, 'origins' | 'originState'> {
  if (a.direct || b.direct || !a.originState || !b.originState)
    return { origins: [], originState: 0 };
  return originFields(
    [...(a.origins ?? []), ...(b.origins ?? [])],
    a.originState === 2 || b.originState === 2
  );
}

/** What the screens are told (absent: not recorded). No name: it comes in only through what is not checked. */
export interface PackageOrigins {
  names: string[];
  more: boolean;
}

export const originsOfRow = (row: {
  direct: boolean;
  origins: string[];
  originState: number;
}): { via?: PackageOrigins } =>
  !row.direct && (row.originState === 1 || row.originState === 2)
    ? { via: { names: row.origins, more: row.originState === 2 } }
    : {};

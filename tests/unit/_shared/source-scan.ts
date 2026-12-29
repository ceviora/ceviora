/**
 * Source-tree helpers shared by the tests that scan the repository's code (no vitest import, no side effects on
 * import): a walker over the source files and the pattern that finds an `export` of a name.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './source-files';

export const SKIPPED_DIRS = new Set(['node_modules', '.next', 'generated']);

/** Repo-relative paths of the files under `entry` (a file or a directory) that match `pattern`. */
// `entry` is any starting point (`[]` if missing); skips node_modules, .next and generated, includes __tests__ and test files
// (the caller's pattern narrows); returns paths. `applicationSources()` (source-files.ts) is fixed to APPLICATION_DIRS /
// APPLICATION_FILES, skips __tests__ and *.test.* / *.spec.*, includes generated, ts/tsx/mts/js/mjs, returns [path, text].
// A check that looks for a word in all code, tests included, uses `sourceFiles`; one on the application's source only, `applicationSources`.
export function sourceFiles(entry: string, pattern: RegExp): string[] {
  const full = join(ROOT, entry);
  if (!existsSync(full)) return [];
  if (statSync(full).isFile()) return pattern.test(entry) ? [entry] : [];
  return readdirSync(full, { withFileTypes: true }).flatMap(item =>
    SKIPPED_DIRS.has(item.name)
      ? []
      : sourceFiles(join(entry, item.name), pattern)
  );
}

/** Matches an `export` of `name`: a declaration (function / const / let / class) or an `export { ... }` list. */
export const exportPattern = (name: string) =>
  new RegExp(
    `export\\s+(?:async\\s+)?(?:function\\*?|const|let|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`
  );

// Everything that becomes part of a request URL in ceviora-replay is checked here, once: no `.` or `..` segment, no
// `.git` directory, a plain character set, a depth limit. The endpoint allowlist, the collector and the analysis all
// use these. No I/O.

const SEGMENT = '(?!\\.{1,2}(?:/|$))(?!\\.git(?:/|$))[A-Za-z0-9_@+.-]+';
export const SAFE_DIR_BODY = `${SEGMENT}(?:/${SEGMENT}){0,5}`;
const SAFE_DIR = new RegExp(`^${SAFE_DIR_BODY}$`);

export const isSafeDir = value =>
  typeof value === 'string' && value.length <= 200 && SAFE_DIR.test(value);

/** A repository-relative directory as a workflow writes it (`./a/b/`) -> `a/b`; '' for the root; null if unsafe. */
export function normalizeDir(value) {
  if (typeof value !== 'string') return null;
  let dir = value.trim();
  while (dir.startsWith('./')) dir = dir.slice(2);
  dir = dir.replace(/\/+$/, '');
  if (dir === '' || dir === '.') return '';
  return isSafeDir(dir) ? dir : null;
}

export const OWNER = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}$/;
export const REPO_NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

/** A tag, a branch or a commit as a `uses:` writes it. Not a place for `..`, a query or a leading `-`. */
export const isSafeRef = value =>
  typeof value === 'string' &&
  /^[A-Za-z0-9_][A-Za-z0-9._/+-]{0,199}$/.test(value) &&
  !value.includes('..') &&
  !value.includes('//') &&
  !value.endsWith('/');

/** Composite actions are followed this deep and this many per run; beyond that the run is asked about. */
export const MAX_ACTION_DEPTH = 3;
export const MAX_ACTION_READS = 30;
/** Other repositories' action files read in one collection. */
export const MAX_EXTERNAL_ACTIONS = 300;

/** The files an action can be described in, in the order to try, for a directory of the repository ('' = the root). */
export const actionFileNames = dir =>
  dir
    ? [`${dir}/action.yml`, `${dir}/action.yaml`]
    : ['action.yml', 'action.yaml'];
/** The key of another repository's action file in a collection. */
export const externalKey = (use, file) => `ext:${use.repo}@${use.ref}:${file}`;

/** owner/name as GitHub writes it. The one check for the repository under investigation and for another one's. */
export const isRepoName = value => {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return parts.length === 2 && OWNER.test(parts[0]) && REPO_NAME.test(parts[1]);
};

/**
 * The files an analysis may open for an action, in the order to try, as the collector fetches them and the card finds
 * them: { key, path, ref, repo? }. `key` is the collection's key for the file (`<sha>:<path>` in the investigated
 * repository, `ext:<owner/repo>@<ref>:<path>` in another one).
 */
export const localActionFiles = (sha, dir) =>
  actionFileNames(dir).map(path => ({ key: `${sha}:${path}`, path, ref: sha }));
export const externalActionFiles = use =>
  actionFileNames(use.path).map(path => ({
    key: externalKey(use, path),
    path,
    ref: use.ref,
    repo: use.repo,
  }));

/**
 * The first of `specs` that exists: its text; null when none does; undefined when one was never collected, so nothing
 * can be said (`onMissing` is told which, so a collector can fetch it). `getKey(key)` is text, null or undefined.
 */
export function firstFile(specs, getKey, onMissing) {
  for (const spec of specs) {
    const text = getKey(spec.key);
    if (text === undefined) {
      onMissing?.(spec);
      return undefined;
    }
    if (text !== null) return text;
  }
  return null;
}

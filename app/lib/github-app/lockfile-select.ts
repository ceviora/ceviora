/**
 * Which root lockfile the App reads, and what it says about the others (ADR-0032 section 7, ADR-0026 section 11).
 * Pure: the tree's names, the ecosystems that are synced and the project's ecosystem go in, the choice and the three
 * stored columns come out. Imports only the data module (types and tables), so it can run anywhere.
 */
import {
  READABLE_LOCKFILES,
  UNSUPPORTED_LOCKFILE_NAMES,
  type LockfileEcosystem,
} from './lockfile-names';

/** The synced ecosystems when nothing says otherwise: npm only (the default of OSV_SYNC_ECOSYSTEMS). */
export const DEFAULT_SYNCED_ECOSYSTEMS: readonly LockfileEcosystem[] = ['npm'];

export interface SelectOptions {
  /** The ecosystems the OSV sync mirrors (the worker reads them once at startup). */
  synced: Iterable<string>;
  /**
   * The ecosystem of the project's head on this ref: undefined when there is no head (any ecosystem may be taken), and
   * 'unknown' for a head whose lockfile kind this code does not know (nothing matches it, fail-closed).
   */
  headEcosystem?: LockfileEcosystem | 'unknown';
}

/** The reasons of the syncDetails column, in the order of SYNC_DETAIL_VALUES. */
type StoredDetail = 'ecosystem-off' | 'ecosystem-mismatch' | 'match-limited';

export interface LockfileColumns {
  checkedLockfile: string | null;
  uncheckedLockfiles: string[];
  syncDetails: StoredDetail[];
}

export interface TreeNames {
  tree: ReadonlyArray<{ path: string; type: string }>;
}

/** The ecosystems given, as a set. A key that is not an ecosystem of the readable table equals none of them, so it enables no read. */
function syncedSet(synced: Iterable<string>): ReadonlySet<string> {
  return new Set(synced);
}

/** Whether a readable lockfile may be taken: its ecosystem is synced and it is the project's ecosystem (when there is one). */
function eligible(
  ecosystem: LockfileEcosystem,
  synced: ReadonlySet<string>,
  head: SelectOptions['headEcosystem']
): boolean {
  return synced.has(ecosystem) && (head === undefined || head === ecosystem);
}

/**
 * The first blob of the preference order whose ecosystem is synced and, when the project has a head, is the head's.
 * undefined when there is none. A directory or other non-blob of the name is not read.
 */
export function chooseReadable(
  tree: TreeNames['tree'],
  options: SelectOptions
) {
  const synced = syncedSet(options.synced);
  const blobs = new Set(
    tree.filter(entry => entry.type === 'blob').map(entry => entry.path)
  );
  return READABLE_LOCKFILES.find(
    file =>
      blobs.has(file.name) &&
      eligible(file.ecosystem, synced, options.headEcosystem)
  );
}

/**
 * Every known root name in the tree, in table order: the readable ones, then the ones known but not readable. A name of
 * UNREAD_LOCKFILES counts whatever its type (as before: a directory called Cargo.lock still marks the tool); one that
 * only the readable table has (pnpm-lock.yaml, package-lock.json) counts as a blob only.
 */
export function knownRootNames(tree: TreeNames['tree']): string[] {
  const present = new Set(tree.map(entry => entry.path));
  const blobs = new Set(
    tree.filter(entry => entry.type === 'blob').map(entry => entry.path)
  );
  const unread = new Set(UNSUPPORTED_LOCKFILE_NAMES);
  const order = [
    ...READABLE_LOCKFILES.map(file => file.name),
    ...UNSUPPORTED_LOCKFILE_NAMES,
  ];
  return [...new Set(order)].filter(name =>
    unread.has(name) ? present.has(name) : blobs.has(name)
  );
}

/**
 * Whether the readable names among `names` are off (their ecosystem is not synced) or a mismatch (synced, but not the
 * project's ecosystem). `project` undefined: no ecosystem to differ from. Names that are not readable say nothing.
 */
export function reasonsFor(
  names: readonly string[],
  project: SelectOptions['headEcosystem'],
  synced: ReadonlySet<string>
): { off: boolean; mismatch: boolean } {
  let off = false;
  let mismatch = false;
  for (const name of names) {
    const file = READABLE_LOCKFILES.find(f => f.name === name);
    if (!file) continue;
    if (!synced.has(file.ecosystem)) off = true;
    else if (project !== undefined && file.ecosystem !== project)
      mismatch = true;
  }
  return { off, mismatch };
}

/**
 * The reasons of the environment (not the limit) that hold for the names, in the order of the closed list. One rule for
 * the writer (`lockfileColumns`) and for the same-head skip, which compares them with what a row holds.
 */
export function environmentReasons(
  names: readonly string[],
  project: SelectOptions['headEcosystem'],
  synced: ReadonlySet<string>
): StoredDetail[] {
  const found = reasonsFor(names, project, synced);
  return [
    ...(found.off ? (['ecosystem-off'] as const) : []),
    ...(found.mismatch ? (['ecosystem-mismatch'] as const) : []),
  ];
}

/**
 * The three columns for a tree. `picked` is the readable lockfile that was chosen (null: none was). With `checked`
 * (the default when one was picked) it is the checked lockfile; without it (it was read and not understood, or its
 * check was refused) nothing was checked, so every known root name is unchecked, the picked one included.
 *
 * Reasons attach to the readable names only: `ecosystem-off` for a readable lockfile whose ecosystem is not
 * synced, `ecosystem-mismatch` for a synced one of another ecosystem than the project's (the head's, else the picked
 * one's). The second lockfile of the same ecosystem, and the names the App cannot read (bun.lock, go.sum), are listed
 * without a reason. `mismatch` adds the reason for a refusal the head's ecosystem could not predict (a race).
 */
export function lockfileColumns(
  tree: TreeNames['tree'],
  picked: string | null,
  options: SelectOptions & {
    checked?: boolean;
    limited?: boolean;
    mismatch?: boolean;
  }
): LockfileColumns {
  const checked = picked !== null && options.checked !== false;
  const pickedFile = READABLE_LOCKFILES.find(file => file.name === picked);
  const others = knownRootNames(tree).filter(name => name !== picked);
  const reasons = environmentReasons(
    others,
    options.headEcosystem ?? pickedFile?.ecosystem,
    syncedSet(options.synced)
  );
  // A refusal the head's ecosystem could not predict adds the mismatch (kept in the order of the closed list)
  const mismatch =
    options.mismatch === true && !reasons.includes('ecosystem-mismatch');
  return {
    checkedLockfile: checked ? picked : null,
    uncheckedLockfiles: checked ? others : knownRootNames(tree),
    syncDetails: [
      ...reasons,
      ...(mismatch ? (['ecosystem-mismatch'] as const) : []),
      ...(options.limited ? (['match-limited'] as const) : []),
    ],
  };
}

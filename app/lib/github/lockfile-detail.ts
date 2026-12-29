/**
 * Fail-closed readers of the three additive columns of github_repositories (ADR-0026 section 11): checkedLockfile,
 * uncheckedLockfiles and syncDetails (written by repo-sync.ts). A value this code does not know is never read as "no
 * problem": it comes back as 'unknown' or as a count. The dropped strings are never returned (they came from the
 * database, and a screen must not show them).
 *
 * The allowed names come from the one table of known-lockfiles.ts unless a caller passes a narrower set: a checked
 * lockfile only from the names the App reads (CHECKED_LOCKFILE_NAMES), an unchecked one from every known name
 * (KNOWN_LOCKFILE_NAMES). This module imports only zod, that data module and github-app/sync-status.ts (zod only), so the web side and the screen can import it (the worker side keeps the old path app/lib/github-app/sync-detail.ts, a re-export).
 */
import { z } from 'zod';
import {
  CHECKED_LOCKFILE_NAMES,
  KNOWN_LOCKFILE_NAMES,
} from './known-lockfiles';
import { SYNC_STATUS } from '@/app/lib/github-app/sync-status';

/**
 * The closed set of reasons. syncStatus gets no new value. Data staleness is not here: it is derived when read from the
 * freshness per ecosystem (app/lib/supply-chain/osv-status.ts).
 */
export const SYNC_DETAIL_VALUES = [
  'ecosystem-off',
  'ecosystem-mismatch',
  'match-limited',
] as const;

type SyncDetail = (typeof SYNC_DETAIL_VALUES)[number];

export type SyncDetailRead = SyncDetail | 'unknown';

const syncDetailSchema = z.enum(SYNC_DETAIL_VALUES);

/**
 * null / undefined / [] -> [] (nothing to say). Known elements are kept (once, in order of appearance); any element this
 * code does not know, and a value that is not an array, become one 'unknown' (never dropped, never "no problem").
 */
export function readSyncDetails(value: unknown): SyncDetailRead[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return ['unknown'];
  const out: SyncDetailRead[] = [];
  for (const item of value) {
    const parsed = syncDetailSchema.safeParse(item);
    const read: SyncDetailRead = parsed.success ? parsed.data : 'unknown';
    if (!out.includes(read)) out.push(read);
  }
  return out;
}

export interface UncheckedLockfilesRead {
  /** Known names, once each, in order of appearance. */
  names: string[];
  /** Elements that were dropped (not in the table, not a string); a value that is not an array counts as 1. */
  unknownCount: number;
}

/** null / undefined / [] -> nothing. The dropped strings are counted, never returned. */
export function readUncheckedLockfiles(
  value: unknown,
  allowedNames: ReadonlySet<string> = KNOWN_LOCKFILE_NAMES
): UncheckedLockfilesRead {
  if (value === null || value === undefined)
    return { names: [], unknownCount: 0 };
  if (!Array.isArray(value)) return { names: [], unknownCount: 1 };
  const names: string[] = [];
  let unknownCount = 0;
  for (const item of value) {
    if (typeof item === 'string' && allowedNames.has(item)) {
      if (!names.includes(item)) names.push(item);
    } else {
      unknownCount += 1;
    }
  }
  return { names, unknownCount };
}

/** What the checkedLockfile column says. A discriminated union, so a caller cannot show 'unknown' as a file name. */
export type CheckedLockfileRead =
  { kind: 'none' } | { kind: 'known'; name: string } | { kind: 'unknown' };

/** null / undefined -> none (nothing was read). A name the App reads -> known. Anything else -> unknown. */
export function readCheckedLockfile(
  value: unknown,
  allowedNames: ReadonlySet<string> = CHECKED_LOCKFILE_NAMES
): CheckedLockfileRead {
  if (value === null || value === undefined) return { kind: 'none' };
  return typeof value === 'string' && allowedNames.has(value)
    ? { kind: 'known', name: value }
    : { kind: 'unknown' };
}

export interface LockfileDetailRow {
  syncStatus: string;
  checkedLockfile: unknown;
  uncheckedLockfiles: unknown;
  syncDetails: unknown;
}

export interface LockfileDetailRead {
  /** What was checked in this row's result: always `none` unless syncStatus is `ok` (only `ok` checked anything). */
  checkedLockfile: CheckedLockfileRead;
  unchecked: UncheckedLockfilesRead & {
    /**
     * True only when the row can say which lockfiles were left unchecked (an allowlist, so a status added later reads
     * as not known): `ok` with a checked lockfile, `no-lockfile`, and `unsupported-lockfile` with at least one unchecked
     * entry (nothing was checked in that status, so the writer always writes one, a lockfile that was read and not
     * understood included). Every other row, including the ones written
     * before these columns (`ok` or `unsupported-lockfile` with nothing in them) and the failures that read no tree,
     * says nothing: an empty list there means "not known", never "none".
     */
    known: boolean;
  };
  reasons: SyncDetailRead[];
}

export interface LockfileNameTables {
  checked?: ReadonlySet<string>;
  unchecked?: ReadonlySet<string>;
}

function uncheckedKnown(
  syncStatus: string,
  checked: CheckedLockfileRead,
  unchecked: UncheckedLockfilesRead
): boolean {
  switch (syncStatus) {
    case SYNC_STATUS.ok:
      return checked.kind !== 'none';
    case SYNC_STATUS.noLockfile:
      return true;
    case SYNC_STATUS.unsupportedLockfile:
      return unchecked.names.length > 0 || unchecked.unknownCount > 0;
    default:
      return false;
  }
}

function reasonsKnown(syncStatus: string): boolean {
  return (
    syncStatus === SYNC_STATUS.ok ||
    syncStatus === SYNC_STATUS.unsupportedLockfile
  );
}

/** Reads the three columns together (see LockfileDetailRead.unchecked.known for which rows can say anything). */
export function readLockfileDetail(
  row: LockfileDetailRow,
  tables: LockfileNameTables = {}
): LockfileDetailRead {
  const checkedLockfile: CheckedLockfileRead =
    row.syncStatus === SYNC_STATUS.ok
      ? readCheckedLockfile(row.checkedLockfile, tables.checked)
      : { kind: 'none' };
  const unchecked = readUncheckedLockfiles(
    row.uncheckedLockfiles,
    tables.unchecked
  );
  return {
    checkedLockfile,
    unchecked: {
      ...unchecked,
      known: uncheckedKnown(row.syncStatus, checkedLockfile, unchecked),
    },
    // Only a row of a result that writes the columns with reasons says them (an allowlist, like `known`): the columns
    // of an `error` or `too-large` row are those of an older result
    reasons: reasonsKnown(row.syncStatus)
      ? readSyncDetails(row.syncDetails)
      : [],
  };
}

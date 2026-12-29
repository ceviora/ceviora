// @vitest-environment node
/**
 * What a reader of the checkedLockfile column says by default (ADR-0026 section 11, ADR-0032 section 7): a checked
 * lockfile is any of the five names the App reads, so no caller has to pass a table; a name the App does not read is
 * never shown as checked.
 */
import { describe, expect, it } from 'vitest';
import {
  READABLE_LOCKFILES,
  UNSUPPORTED_LOCKFILE_NAMES,
} from '@/app/lib/github-app/lockfile-names';
import {
  readCheckedLockfile,
  readLockfileDetail,
} from '@/app/lib/github-app/sync-detail';

const READABLE = new Set(READABLE_LOCKFILES.map(f => f.name));

describe('the default reader of the checked lockfile column', () => {
  it.each(READABLE_LOCKFILES.map(f => f.name))('%s reads as known', name => {
    expect(readCheckedLockfile(name)).toEqual({ kind: 'known', name });
  });

  it('readLockfileDetail on an ok row with Cargo.lock says known', () => {
    expect(
      readLockfileDetail({
        syncStatus: 'ok',
        checkedLockfile: 'Cargo.lock',
        uncheckedLockfiles: [],
        syncDetails: [],
      }).checkedLockfile
    ).toEqual({ kind: 'known', name: 'Cargo.lock' });
  });

  it.each(UNSUPPORTED_LOCKFILE_NAMES.filter(name => !READABLE.has(name)))(
    '%s, which the App does not read, reads as unknown',
    name => {
      expect(readCheckedLockfile(name)).toEqual({ kind: 'unknown' });
    }
  );

  it('anything else reads as unknown, and null as none', () => {
    for (const value of ['evil.lock', '', 3, 'cargo.lock', 'sub/uv.lock'])
      expect(readCheckedLockfile(value)).toEqual({ kind: 'unknown' });
    expect(readCheckedLockfile(null)).toEqual({ kind: 'none' });
  });
});

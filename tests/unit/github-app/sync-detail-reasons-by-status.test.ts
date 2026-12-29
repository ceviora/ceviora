// @vitest-environment node
/**
 * The reasons of syncDetails are read only from a row whose result writes them (`ok`, `unsupported-lockfile`): the columns
 * of an `error` or `too-large` row are those of an older result (ADR-0026 section 11). Also: the default synced set of the
 * App is the default of the OSV sync, and `reasonsFor`.
 */
import { describe, expect, it } from 'vitest';
import { readLockfileDetail } from '@/app/lib/github-app/sync-detail';
import {
  DEFAULT_SYNCED_ECOSYSTEMS,
  reasonsFor,
} from '@/app/lib/github-app/lockfile-select';
import { DEFAULT_OSV_SYNC_ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';

const row = (syncStatus: string) => ({
  syncStatus,
  checkedLockfile: 'pnpm-lock.yaml',
  uncheckedLockfiles: ['uv.lock'],
  syncDetails: ['ecosystem-off', 'match-limited'],
});

describe('reasons by status', () => {
  it.each(['ok', 'unsupported-lockfile'])('%s says its reasons', status => {
    expect(readLockfileDetail(row(status)).reasons).toEqual([
      'ecosystem-off',
      'match-limited',
    ]);
  });

  it.each([
    'error',
    'too-large',
    'pending',
    'no-lockfile',
    'not-found',
    'forbidden',
    'something-new',
  ])('%s says none, whatever the column holds', status => {
    expect(readLockfileDetail(row(status)).reasons).toEqual([]);
  });
});

describe('the synced set', () => {
  it('the default of the App is the default of the OSV sync', () => {
    expect([...DEFAULT_SYNCED_ECOSYSTEMS]).toEqual([
      ...DEFAULT_OSV_SYNC_ECOSYSTEMS,
    ]);
  });

  it('reasonsFor: off, mismatch, and nothing for names that are not readable or of the project', () => {
    const synced = new Set(['npm', 'pypi']);
    expect(reasonsFor(['uv.lock'], 'npm', synced)).toEqual({
      off: false,
      mismatch: true,
    });
    expect(reasonsFor(['Cargo.lock'], 'npm', synced)).toEqual({
      off: true,
      mismatch: false,
    });
    expect(reasonsFor(['yarn.lock', 'go.sum', '<x>'], 'npm', synced)).toEqual({
      off: false,
      mismatch: false,
    });
    expect(reasonsFor(['package-lock.json'], 'npm', synced)).toEqual({
      off: false,
      mismatch: false,
    });
    expect(reasonsFor(['uv.lock'], undefined, synced)).toEqual({
      off: false,
      mismatch: false,
    });
    expect(reasonsFor(['uv.lock'], 'unknown', synced)).toEqual({
      off: false,
      mismatch: true,
    });
  });
});

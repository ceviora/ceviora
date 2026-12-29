import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SYNC_DETAIL_VALUES,
  readCheckedLockfile,
  readLockfileDetail,
  readSyncDetails,
  readUncheckedLockfiles,
} from '@/app/lib/github-app/sync-detail';

const NAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'Cargo.lock',
  'uv.lock',
]);

describe('readSyncDetails', () => {
  it('keeps every known value', () => {
    expect(readSyncDetails([...SYNC_DETAIL_VALUES])).toEqual([
      ...SYNC_DETAIL_VALUES,
    ]);
  });
  it('reads null, undefined and [] (an old row) as nothing', () => {
    expect(readSyncDetails(null)).toEqual([]);
    expect(readSyncDetails(undefined)).toEqual([]);
    expect(readSyncDetails([])).toEqual([]);
  });
  it('returns an unknown element as one unknown, never as no problem', () => {
    expect(readSyncDetails(['match-limited', 'ok', 'x', 3])).toEqual([
      'match-limited',
      'unknown',
    ]);
    expect(readSyncDetails(['data-stale'])).toEqual(['unknown']);
    expect(readSyncDetails('ecosystem-off')).toEqual(['unknown']);
  });
});

describe('readUncheckedLockfiles', () => {
  it('reads null and [] as nothing', () => {
    expect(readUncheckedLockfiles(null, NAMES)).toEqual({
      names: [],
      unknownCount: 0,
    });
    expect(readUncheckedLockfiles([], NAMES)).toEqual({
      names: [],
      unknownCount: 0,
    });
  });
  it('keeps known names once, in order', () => {
    expect(
      readUncheckedLockfiles(['uv.lock', 'Cargo.lock', 'uv.lock'], NAMES)
    ).toEqual({
      names: ['uv.lock', 'Cargo.lock'],
      unknownCount: 0,
    });
  });
  it('counts foreign and non-string elements and never returns them', () => {
    const r = readUncheckedLockfiles(
      ['<script>', '../Cargo.lock', 7, null, 'Cargo.lock'],
      NAMES
    );
    expect(r).toEqual({ names: ['Cargo.lock'], unknownCount: 4 });
    expect(JSON.stringify(r)).not.toContain('script');
  });
  it('counts a value that is not an array as unknown', () => {
    expect(readUncheckedLockfiles('Cargo.lock', NAMES)).toEqual({
      names: [],
      unknownCount: 1,
    });
  });
});

describe('readCheckedLockfile', () => {
  it('reads null, a known name and an unknown value apart', () => {
    expect(readCheckedLockfile(null, NAMES)).toEqual({ kind: 'none' });
    expect(readCheckedLockfile('pnpm-lock.yaml', NAMES)).toEqual({
      kind: 'known',
      name: 'pnpm-lock.yaml',
    });
    for (const value of ['evil.lock', '', 3, 'unknown'])
      expect(readCheckedLockfile(value, NAMES)).toEqual({ kind: 'unknown' });
  });

  it('by default shows only a lockfile the App reads as checked (SEC-5)', () => {
    expect(readCheckedLockfile('pnpm-lock.yaml')).toEqual({
      kind: 'known',
      name: 'pnpm-lock.yaml',
    });
    expect(readCheckedLockfile('package-lock.json').kind).toBe('known');
    for (const name of ['bun.lock', 'go.sum', 'Pipfile.lock'])
      expect(readCheckedLockfile(name)).toEqual({ kind: 'unknown' });
  });

  it('by default reads every known name, read or not, as unchecked', () => {
    expect(
      readUncheckedLockfiles(['Cargo.lock', 'yarn.lock', 'package-lock.json'])
    ).toEqual({
      names: ['Cargo.lock', 'yarn.lock', 'package-lock.json'],
      unknownCount: 0,
    });
  });
});

describe('readLockfileDetail', () => {
  const row = (extra: Record<string, unknown>) => ({
    syncStatus: 'ok',
    checkedLockfile: 'pnpm-lock.yaml',
    uncheckedLockfiles: [],
    syncDetails: [],
    ...extra,
  });
  const known = (extra: Record<string, unknown>) =>
    readLockfileDetail(row(extra)).unchecked.known;

  it('says an old ok row with no checked lockfile cannot tell whether one was left unchecked', () => {
    expect(
      readLockfileDetail(row({ checkedLockfile: null })).unchecked
    ).toEqual({ names: [], unknownCount: 0, known: false });
  });

  it('knows a new ok row and a no-lockfile row', () => {
    expect(known({})).toBe(true);
    expect(known({ checkedLockfile: 'evil.lock' })).toBe(true);
    expect(known({ syncStatus: 'no-lockfile', checkedLockfile: null })).toBe(
      true
    );
  });

  it('does not know an unsupported-lockfile row with nothing in it (written before the columns, CRO-5)', () => {
    expect(
      known({ syncStatus: 'unsupported-lockfile', checkedLockfile: null })
    ).toBe(false);
  });

  it('knows an unsupported-lockfile row the writer filled', () => {
    expect(
      known({
        syncStatus: 'unsupported-lockfile',
        checkedLockfile: null,
        uncheckedLockfiles: ['Cargo.lock'],
      })
    ).toBe(true);
    expect(
      known({
        syncStatus: 'unsupported-lockfile',
        checkedLockfile: null,
        uncheckedLockfiles: ['evil.lock'],
      })
    ).toBe(true);
    expect(
      known({
        syncStatus: 'unsupported-lockfile',
        uncheckedLockfiles: ['pnpm-lock.yaml'],
      })
    ).toBe(true);
  });

  it('does not take a checked lockfile alone as knowing an unsupported-lockfile row (TPA-7)', () => {
    expect(known({ syncStatus: 'unsupported-lockfile' })).toBe(false);
  });

  it('reads no checked lockfile unless the row is ok (TPA-7, CRO-8)', () => {
    for (const syncStatus of ['unsupported-lockfile', 'error', 'no-lockfile'])
      expect(readLockfileDetail(row({ syncStatus })).checkedLockfile).toEqual({
        kind: 'none',
      });
    expect(readLockfileDetail(row({})).checkedLockfile).toEqual({
      kind: 'known',
      name: 'pnpm-lock.yaml',
    });
  });

  it.each(['pending', 'error', 'forbidden', 'not-found', 'too-large', 'later'])(
    'does not know a %s row, whatever its columns hold',
    syncStatus => {
      expect(known({ syncStatus })).toBe(false);
      expect(known({ syncStatus, uncheckedLockfiles: ['Cargo.lock'] })).toBe(
        false
      );
    }
  );

  it('reads the three columns together', () => {
    expect(
      readLockfileDetail(
        row({
          uncheckedLockfiles: ['Cargo.lock'],
          syncDetails: ['ecosystem-off'],
        }),
        { checked: NAMES, unchecked: NAMES }
      )
    ).toEqual({
      checkedLockfile: { kind: 'known', name: 'pnpm-lock.yaml' },
      unchecked: { names: ['Cargo.lock'], unknownCount: 0, known: true },
      reasons: ['ecosystem-off'],
    });
  });
});

describe('schema', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  const model = schema.slice(
    schema.indexOf('model GithubRepository {'),
    schema.indexOf('@@map("github_repositories")')
  );
  it('adds the columns additively (nullable or defaulted) with a length', () => {
    expect(model).toMatch(/checkedLockfile\s+String\?\s+@db\.VarChar\(64\)/);
    expect(model).toMatch(
      /uncheckedLockfiles\s+String\[\]\s+@default\(\[\]\)\s+@db\.VarChar\(64\)/
    );
    expect(model).toMatch(
      /syncDetails\s+String\[\]\s+@default\(\[\]\)\s+@db\.VarChar\(32\)/
    );
    expect(model).not.toMatch(/\bsyncDetail\s/);
  });
});

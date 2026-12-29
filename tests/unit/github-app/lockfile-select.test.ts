// @vitest-environment node
/**
 * Which root lockfile the App reads, and the three stored columns (ADR-0032 section 7, ADR-0026 section 11): the choice
 * over the five readable names x the project's head x the synced ecosystems, the stored names, and the reasons.
 */
import { describe, expect, it } from 'vitest';
import {
  findLockfile,
  LOCKFILE_NAMES,
  UNSUPPORTED_LOCKFILE_NAMES,
} from '@/app/lib/github-app/lockfile';
import {
  CHECKED_LOCKFILE_NAMES,
  KNOWN_LOCKFILE_NAMES,
  READABLE_LOCKFILES,
} from '@/app/lib/github-app/lockfile-names';
import {
  knownRootNames,
  lockfileColumns,
  type SelectOptions,
} from '@/app/lib/github-app/lockfile-select';
import {
  LOCKFILE_ECOSYSTEM,
  LOCKFILE_KINDS,
} from '@/app/lib/supply-chain/ecosystems';
import { readLockfileDetail } from '@/app/lib/github-app/sync-detail';

const sha = 'c'.repeat(40);
const blob = (path: string) => ({ path, type: 'blob', sha, size: 10 });
const tree = (...entries: ReturnType<typeof blob>[]) => ({
  truncated: false,
  tree: entries,
});

const HEADS = [undefined, 'npm', 'pypi', 'crates.io', 'unknown'] as const;
const SYNCS: string[][] = [
  [],
  ['npm'],
  ['pypi'],
  ['crates.io'],
  ['npm', 'pypi'],
  ['npm', 'crates.io'],
  ['npm', 'pypi', 'crates.io'],
];

/** The rule of the decision, written out again without the module under test. */
function oracle(
  names: string[],
  synced: string[],
  head: (typeof HEADS)[number]
): string | null {
  for (const file of READABLE_LOCKFILES) {
    if (!names.includes(file.name)) continue;
    if (!synced.includes(file.ecosystem)) continue;
    if (head !== undefined && head !== file.ecosystem) continue;
    return file.name;
  }
  return null;
}

describe('the readable table', () => {
  it('is the six names in the order of preference, and agrees with the contract', () => {
    expect(READABLE_LOCKFILES.map(f => f.name)).toEqual([
      'pnpm-lock.yaml',
      'package-lock.json',
      'uv.lock',
      'poetry.lock',
      'Cargo.lock',
      'yarn.lock',
    ]);
    expect(READABLE_LOCKFILES.map(f => f.kind).sort()).toEqual(
      [...LOCKFILE_KINDS].sort()
    );
    for (const file of READABLE_LOCKFILES)
      expect(file.ecosystem).toBe(LOCKFILE_ECOSYSTEM[file.kind]);
    expect([...CHECKED_LOCKFILE_NAMES]).toEqual(
      READABLE_LOCKFILES.map(f => f.name)
    );
  });

  it('keeps the old tables as they were', () => {
    expect(LOCKFILE_NAMES.map(l => l.name)).toEqual([
      'pnpm-lock.yaml',
      'package-lock.json',
    ]);
    for (const name of ['uv.lock', 'poetry.lock', 'Cargo.lock'])
      expect(UNSUPPORTED_LOCKFILE_NAMES).toContain(name);
    for (const name of CHECKED_LOCKFILE_NAMES)
      expect(KNOWN_LOCKFILE_NAMES.has(name)).toBe(true);
  });
});

describe('findLockfile: the choice', () => {
  it('every readable name alone, over every head and every synced set', () => {
    for (const file of READABLE_LOCKFILES)
      for (const head of HEADS)
        for (const synced of SYNCS) {
          const found = findLockfile(tree(blob(file.name)), {
            synced,
            headEcosystem: head,
          });
          const expected = oracle([file.name], synced, head);
          if (expected === null)
            expect(found, `${file.name} ${head} ${synced}`).toEqual({
              found: 'unsupported',
            });
          else
            expect(found, `${file.name} ${head} ${synced}`).toEqual({
              found: 'file',
              file: { name: file.name, kind: file.kind },
              entry: blob(file.name),
            });
        }
  });

  it('all five present: the first of the order that is synced and the head s ecosystem', () => {
    const all = tree(...READABLE_LOCKFILES.map(f => blob(f.name)));
    for (const head of HEADS)
      for (const synced of SYNCS) {
        const found = findLockfile(all, { synced, headEcosystem: head });
        const expected = oracle(
          READABLE_LOCKFILES.map(f => f.name),
          synced,
          head
        );
        if (expected === null)
          expect(found.found, `${head} ${synced}`).toBe('unsupported');
        else
          expect(found, `${head} ${synced}`).toMatchObject({
            found: 'file',
            file: { name: expected },
          });
      }
  });

  it('an unknown head matches nothing (fail-closed)', () => {
    const all = tree(...READABLE_LOCKFILES.map(f => blob(f.name)));
    expect(
      findLockfile(all, {
        synced: ['npm', 'pypi', 'crates.io'],
        headEcosystem: 'unknown',
      }).found
    ).toBe('unsupported');
  });

  it('a lockfile of the head s ecosystem is taken even when it is later in the order', () => {
    expect(
      findLockfile(tree(blob('pnpm-lock.yaml'), blob('uv.lock')), {
        synced: ['npm', 'pypi'],
        headEcosystem: 'pypi',
      })
    ).toMatchObject({ found: 'file', file: { name: 'uv.lock' } });
  });

  it('reads the exact name in the root only, and only a blob', () => {
    const options: SelectOptions = {
      synced: ['npm', 'pypi', 'crates.io'],
    };
    for (const path of [
      'cargo.lock',
      'CARGO.LOCK',
      'sub/uv.lock',
      'sub/Cargo.lock',
      'poetry.lock/',
      ' uv.lock',
      'uv.lock\n',
      'uv.lock.bak',
    ])
      expect(findLockfile(tree(blob(path)), options)).toEqual({
        found: 'none',
      });
    for (const type of ['tree', 'commit', 'symlink'])
      expect(
        findLockfile(
          { truncated: false, tree: [{ path: 'uv.lock', type, sha }] },
          options
        ).found
      ).not.toBe('file');
  });

  it('with no options it is what it was: the npm pair only, and no more than that', () => {
    for (const unread of ['uv.lock', 'poetry.lock', 'Cargo.lock'])
      expect(findLockfile(tree(blob(unread)))).toEqual({
        found: 'unsupported',
      });
    expect(findLockfile(tree(blob('uv.lock'), blob('pnpm-lock.yaml')))).toEqual(
      {
        found: 'file',
        file: { name: 'pnpm-lock.yaml', kind: 'pnpm-lock' },
        entry: blob('pnpm-lock.yaml'),
      }
    );
    expect(
      findLockfile({
        truncated: false,
        tree: [{ path: 'pnpm-lock.yaml', type: 'tree', sha }],
      })
    ).toEqual({ found: 'none' });
    expect(findLockfile({ truncated: true, tree: [] })).toEqual({
      found: 'truncated',
    });
  });
});

describe('the stored names and reasons', () => {
  const ALL = ['npm', 'pypi', 'crates.io'];

  it('keeps only the known table: a name from the tree that is not in it is never stored', () => {
    const hostile = [
      '<script>.lock',
      'a\nb.lock',
      'pnpm-lock.yaml ',
      '../uv.lock',
      '__proto__',
      'constructor',
    ];
    const entries = [
      ...hostile.map(blob),
      blob('pnpm-lock.yaml'),
      blob('Cargo.lock'),
      blob('yarn.lock'),
    ];
    const columns = lockfileColumns(entries, 'pnpm-lock.yaml', {
      synced: ALL,
    });
    expect(columns.checkedLockfile).toBe('pnpm-lock.yaml');
    expect(columns.uncheckedLockfiles).toEqual(['Cargo.lock', 'yarn.lock']);
    for (const name of columns.uncheckedLockfiles)
      expect(KNOWN_LOCKFILE_NAMES.has(name)).toBe(true);
    expect(
      knownRootNames(entries).every(n => KNOWN_LOCKFILE_NAMES.has(n))
    ).toBe(true);
  });

  it('no known name: the three columns are empty (no-lockfile)', () => {
    expect(lockfileColumns([blob('README.md')], null, { synced: ALL })).toEqual(
      { checkedLockfile: null, uncheckedLockfiles: [], syncDetails: [] }
    );
  });

  it('unchecked names are listed in table order', () => {
    expect(
      knownRootNames([
        blob('go.sum'),
        blob('Cargo.lock'),
        blob('yarn.lock'),
        blob('uv.lock'),
        blob('package-lock.json'),
      ])
    ).toEqual([
      'package-lock.json',
      'uv.lock',
      'Cargo.lock',
      'yarn.lock',
      'go.sum',
    ]);
  });

  it('npm checked, uv.lock and Cargo.lock beside it: off when not synced, mismatch when synced', () => {
    const entries = [
      blob('pnpm-lock.yaml'),
      blob('uv.lock'),
      blob('Cargo.lock'),
    ];
    expect(
      lockfileColumns(entries, 'pnpm-lock.yaml', { synced: ['npm'] })
    ).toEqual({
      checkedLockfile: 'pnpm-lock.yaml',
      uncheckedLockfiles: ['uv.lock', 'Cargo.lock'],
      syncDetails: ['ecosystem-off'],
    });
    expect(lockfileColumns(entries, 'pnpm-lock.yaml', { synced: ALL })).toEqual(
      {
        checkedLockfile: 'pnpm-lock.yaml',
        uncheckedLockfiles: ['uv.lock', 'Cargo.lock'],
        syncDetails: ['ecosystem-mismatch'],
      }
    );
    expect(
      lockfileColumns(entries, 'pnpm-lock.yaml', { synced: ['npm', 'pypi'] })
        .syncDetails
    ).toEqual(['ecosystem-off', 'ecosystem-mismatch']);
  });

  it('the second lockfile of the same ecosystem, and a format the App cannot read, get no reason', () => {
    expect(
      lockfileColumns(
        [
          blob('pnpm-lock.yaml'),
          blob('package-lock.json'),
          blob('yarn.lock'),
          blob('go.sum'),
        ],
        'pnpm-lock.yaml',
        { synced: ['npm'] }
      )
    ).toEqual({
      checkedLockfile: 'pnpm-lock.yaml',
      uncheckedLockfiles: ['package-lock.json', 'yarn.lock', 'go.sum'],
      syncDetails: [],
    });
  });

  it('nothing checked because of the head: the reason is a mismatch, and every name is unchecked', () => {
    const entries = [blob('pnpm-lock.yaml'), blob('package-lock.json')];
    expect(
      lockfileColumns(entries, null, { synced: ALL, headEcosystem: 'pypi' })
    ).toEqual({
      checkedLockfile: null,
      uncheckedLockfiles: ['pnpm-lock.yaml', 'package-lock.json'],
      syncDetails: ['ecosystem-mismatch'],
    });
    expect(
      lockfileColumns(entries, null, { synced: ALL, headEcosystem: 'unknown' })
        .syncDetails
    ).toEqual(['ecosystem-mismatch']);
  });

  it('nothing checkable because the ecosystem is off: ecosystem-off, never an empty list', () => {
    const columns = lockfileColumns([blob('uv.lock')], null, {
      synced: ['npm'],
    });
    expect(columns).toEqual({
      checkedLockfile: null,
      uncheckedLockfiles: ['uv.lock'],
      syncDetails: ['ecosystem-off'],
    });
  });

  it('a lockfile that was read and not understood is listed too, judged by its own ecosystem', () => {
    expect(
      lockfileColumns([blob('uv.lock'), blob('Cargo.lock')], 'uv.lock', {
        synced: ['pypi', 'crates.io'],
        checked: false,
      })
    ).toEqual({
      checkedLockfile: null,
      uncheckedLockfiles: ['uv.lock', 'Cargo.lock'],
      syncDetails: ['ecosystem-mismatch'],
    });
  });

  it('a refusal that the head could not predict adds the mismatch, and the limit adds match-limited last', () => {
    expect(
      lockfileColumns([blob('pnpm-lock.yaml')], 'pnpm-lock.yaml', {
        synced: ['npm'],
        checked: false,
        mismatch: true,
      })
    ).toEqual({
      checkedLockfile: null,
      uncheckedLockfiles: ['pnpm-lock.yaml'],
      syncDetails: ['ecosystem-mismatch'],
    });
    expect(
      lockfileColumns(
        [blob('pnpm-lock.yaml'), blob('uv.lock')],
        'pnpm-lock.yaml',
        {
          synced: ['npm'],
          limited: true,
        }
      ).syncDetails
    ).toEqual(['ecosystem-off', 'match-limited']);
  });

  it('what is written reads back as known (the readers of ADR-0026 section 11)', () => {
    const entries = [blob('uv.lock'), blob('Cargo.lock'), blob('go.sum')];
    const columns = lockfileColumns(entries, 'uv.lock', {
      synced: ['pypi'],
      limited: true,
    });
    const read = readLockfileDetail({ syncStatus: 'ok', ...columns });
    expect(read.checkedLockfile).toEqual({ kind: 'known', name: 'uv.lock' });
    expect(read.unchecked).toEqual({
      names: ['Cargo.lock', 'go.sum'],
      unknownCount: 0,
      known: true,
    });
    expect(read.reasons).toEqual(['ecosystem-off', 'match-limited']);
  });
});

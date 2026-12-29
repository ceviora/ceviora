// @vitest-environment node
// The one owner/repo check, and the one mapping from "a file the analysis opens" to the collection's key. Pure.
import { describe, expect, it, vi } from 'vitest';
import {
  actionFileNames,
  externalActionFiles,
  externalKey,
  firstFile,
  isRepoName,
  localActionFiles,
} from '../../../cli/lib/replay-paths.mjs';
import { validateIncident } from '../../../cli/lib/replay-incident.mjs';

describe('isRepoName', () => {
  it.each([
    'o/r',
    'Owner/Repo',
    'my-org/my.repo_1',
    'a/b.js',
    'a1/.github',
    '_x/y',
  ])('accepts %s', value => {
    expect(isRepoName(value)).toBe(true);
  });

  it.each([
    '',
    'o',
    'o/',
    '/r',
    'a/b/c',
    '../r',
    'o/..',
    'o/.',
    './r',
    'o r/x',
    'o/r x',
    'o/r?x',
    '-o/r',
    `${'o'.repeat(40)}/r`,
    `o/${'r'.repeat(101)}`,
    5,
    null,
  ])('refuses %s', value => {
    expect(isRepoName(value as string)).toBe(false);
  });

  it("is the check of a definition's action repository, too", () => {
    const base = {
      schema: 'ceviora-incident/1',
      id: 'x',
      title: 'T',
      kind: 'action',
      period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
      variants: {
        readsRunnerMemory: false,
        wiper: false,
        selfPropagating: false,
      },
      steps: [{ text: 'Revoke' }],
      sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
    };
    expect(() =>
      validateIncident({ ...base, match: { action: { repo: 'o/r' } } })
    ).not.toThrow();
    for (const repo of ['o/..', '../r', 'a/b/c', 'o/r?x']) {
      expect(
        () => validateIncident({ ...base, match: { action: { repo } } }),
        repo
      ).toThrow();
    }
  });
});

describe('the files an analysis opens, and their keys', () => {
  it('a local action: action.yml, then action.yaml, in the directory (or the root), keyed by commit', () => {
    expect(actionFileNames('')).toEqual(['action.yml', 'action.yaml']);
    expect(localActionFiles('abc', 'a/b')).toEqual([
      { key: 'abc:a/b/action.yml', path: 'a/b/action.yml', ref: 'abc' },
      { key: 'abc:a/b/action.yaml', path: 'a/b/action.yaml', ref: 'abc' },
    ]);
  });

  it("another repository's action: keyed by repository and ref, with the sub-path", () => {
    const use = { repo: 'o/r', path: 'sub/dir', ref: 'v1' };
    expect(externalKey(use, 'x')).toBe('ext:o/r@v1:x');
    expect(externalActionFiles(use)).toEqual([
      {
        key: 'ext:o/r@v1:sub/dir/action.yml',
        path: 'sub/dir/action.yml',
        ref: 'v1',
        repo: 'o/r',
      },
      {
        key: 'ext:o/r@v1:sub/dir/action.yaml',
        path: 'sub/dir/action.yaml',
        ref: 'v1',
        repo: 'o/r',
      },
    ]);
    expect(
      externalActionFiles({ repo: 'o/r', path: '', ref: 'v1' })[0].path
    ).toBe('action.yml');
  });
});

describe('firstFile', () => {
  const specs = [{ key: 'a' }, { key: 'b' }];
  const getter = (table: Record<string, string | null>) => (key: string) =>
    table[key];

  it('is the first file that exists', () => {
    expect(firstFile(specs, getter({ a: null, b: 'text' }))).toBe('text');
    expect(firstFile(specs, getter({ a: 'first', b: 'text' }))).toBe('first');
  });

  it('is null when none exists', () => {
    expect(firstFile(specs, getter({ a: null, b: null }))).toBeNull();
    expect(firstFile([], getter({}))).toBeNull();
  });

  it('is undefined, and says which, when one was never collected (the next is not tried)', () => {
    const onMissing = vi.fn();
    expect(firstFile(specs, getter({ a: null }), onMissing)).toBeUndefined();
    expect(onMissing).toHaveBeenCalledWith({ key: 'b' });
    expect(firstFile(specs, getter({}))).toBeUndefined(); // no callback needed
  });
});

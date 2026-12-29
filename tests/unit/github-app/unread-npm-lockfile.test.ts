/**
 * Which unread root lockfile keeps a repository's npm dependency hints (CRO-2 / CRO-4 of the unread-lockfile fix): a
 * lockfile of another npm tool (yarn.lock, bun.lockb) means npm dependencies that are not known, so they stay; only
 * lockfiles of other ecosystems mean no npm dependency.
 */
import { describe, expect, it } from 'vitest';
import { hasUnreadNpmLockfile } from '@/app/lib/github-app/lockfile';

const tree = (...names: string[]) => ({
  tree: names.map(path => ({
    path,
    type: 'blob' as const,
    sha: 'a'.repeat(40),
  })),
});

describe('hasUnreadNpmLockfile', () => {
  it.each(['yarn.lock', 'bun.lockb', 'bun.lock', 'npm-shrinkwrap.json'])(
    'is true for %s',
    name => expect(hasUnreadNpmLockfile(tree(name))).toBe(true)
  );

  it.each([['Cargo.lock'], ['go.sum'], ['uv.lock', 'Gemfile.lock'], []])(
    'is false for %j (no npm tool)',
    (...names: string[]) =>
      expect(hasUnreadNpmLockfile(tree(...names))).toBe(false)
  );

  it('is true when a yarn.lock sits beside a Cargo.lock', () => {
    expect(hasUnreadNpmLockfile(tree('Cargo.lock', 'yarn.lock'))).toBe(true);
  });

  it('reads exact root names only', () => {
    expect(hasUnreadNpmLockfile(tree('Yarn.lock', 'sub/yarn.lock'))).toBe(
      false
    );
  });
});

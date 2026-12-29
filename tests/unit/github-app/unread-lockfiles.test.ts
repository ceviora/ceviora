import { describe, expect, it } from 'vitest';
import {
  findLockfile,
  LOCKFILE_NAMES,
  UNREAD_LOCKFILES,
  UNSUPPORTED_LOCKFILE_NAMES,
} from '@/app/lib/github-app/lockfile';
import github from '@/app/lib/i18n/messages/github';

// A repository whose dependencies the App does not read is "unsupported", never "no lockfile": zero findings must not
// read as "no dependency problem" for a Rust or Python repository.
describe('lockfiles of other ecosystems in the root', () => {
  const sha = 'b'.repeat(40);
  const entry = (path: string, type = 'blob') => ({ path, type, sha, size: 5 });

  it.each(UNSUPPORTED_LOCKFILE_NAMES)('%s alone is unsupported', name => {
    expect(findLockfile({ truncated: false, tree: [entry(name)] })).toEqual({
      found: 'unsupported',
    });
  });

  it('names the ecosystems of Rust, Python, Ruby and Go', () => {
    const names = new Set(UNSUPPORTED_LOCKFILE_NAMES);
    for (const name of [
      'Cargo.lock',
      'uv.lock',
      'poetry.lock',
      'requirements.txt',
      'Gemfile.lock',
      'go.sum',
    ])
      expect(names.has(name)).toBe(true);
  });

  it('a read lockfile wins over any unread one', () => {
    for (const unread of UNSUPPORTED_LOCKFILE_NAMES) {
      expect(
        findLockfile({
          truncated: false,
          tree: [entry(unread), entry('pnpm-lock.yaml')],
        })
      ).toMatchObject({ found: 'file', file: { kind: 'pnpm-lock' } });
      expect(
        findLockfile({
          truncated: false,
          tree: [entry('package-lock.json'), entry(unread)],
        })
      ).toMatchObject({ found: 'file', file: { kind: 'package-lock' } });
    }
  });

  it('matches the exact name in the root only', () => {
    for (const path of [
      'cargo.lock',
      'CARGO.LOCK',
      'sub/Cargo.lock',
      'Cargo.lock.bak',
      'Cargo.lock/',
      ' Cargo.lock',
    ])
      expect(findLockfile({ truncated: false, tree: [entry(path)] })).toEqual({
        found: 'none',
      });
  });

  it('a directory with an unread name is not a lockfile, but still marks the tool', () => {
    // The list is a statement about the tool in the root: a tree entry of that name is rare and harmless to report
    expect(
      findLockfile({ truncated: false, tree: [entry('Cargo.lock', 'tree')] })
    ).toEqual({ found: 'unsupported' });
  });

  it('the list has no duplicates and never names a lockfile the App reads', () => {
    expect(new Set(UNSUPPORTED_LOCKFILE_NAMES).size).toBe(
      UNSUPPORTED_LOCKFILE_NAMES.length
    );
    const read = new Set(LOCKFILE_NAMES.map(file => file.name));
    for (const name of UNSUPPORTED_LOCKFILE_NAMES)
      expect(read.has(name)).toBe(false);
    for (const lockfile of UNREAD_LOCKFILES) {
      expect(lockfile.name).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(lockfile.ecosystem).not.toBe('');
    }
  });
});

describe('the words for a lockfile that is not read', () => {
  it.each(['ja', 'en'] as const)(
    '%s: the hint says nothing was matched and that it is not a clean result',
    lang => {
      const hint = github[lang].statusHint['unsupported-lockfile'];
      expect(hint).toContain('Cargo.lock');
      expect(hint).toContain('uv.lock');
      expect(hint).toContain(
        lang === 'ja'
          ? '依存に問題が無いという意味ではありません'
          : 'does not mean the dependencies are safe'
      );
    }
  );

  it.each(['ja', 'en'] as const)(
    '%s: no-lockfile no longer claims that only the two npm files exist',
    lang => {
      const words = [
        github[lang].statusHint['no-lockfile'],
        github[lang].guide.lockfileNone,
      ].join('\n');
      expect(words).not.toMatch(/pnpm-lock\.yaml/);
      expect(words).not.toMatch(/npm 以外の言語|languages other than npm/);
    }
  );

  it.each(['ja', 'en'] as const)(
    '%s: the CLI words name the Python lockfiles it reads',
    lang => {
      const cli = github[lang].guide.lockfileCli;
      expect(cli).toContain('uv.lock');
      expect(cli).toContain('poetry.lock');
      expect(cli).not.toMatch(/CLI が読めるのも|The CLI also reads only/);
    }
  );
});

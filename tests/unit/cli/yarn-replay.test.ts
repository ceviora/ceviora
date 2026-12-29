// What ceviora-replay reads in a yarn 1 lockfile where `resolutions` put something in place of the package a range names.
import { describe, expect, it } from 'vitest';
import { parseYarnLock } from '@/cli/lib/lockfile.mjs';

const NPM = 'https://registry.yarnpkg.com';
const entry = (header: string, version: string, resolved: string | null) =>
  [
    '# yarn lockfile v1',
    '',
    `${header}:`,
    `  version "${version}"`,
    ...(resolved ? [`  resolved "${resolved}"`] : []),
    '',
  ].join('\n');
const read = (lock: string) => {
  const r = parseYarnLock(lock);
  return {
    names: r.components.map(
      (c: { name: string; version: string }) => `${c.name}@${c.version}`
    ),
    skipped: Object.fromEntries(
      Object.entries(r.skipped).filter(([, n]) => (n as number) > 0)
    ),
  };
};

describe('ceviora-replay on a yarn 1 lockfile with resolutions', () => {
  it.each([
    ['file:./a.tgz', 'file:./a.tgz#0123', 'local'],
    ['./a.tgz', 'file:./a.tgz#0123', 'local'],
    ['file:./a', null, 'local'],
    ['../a', null, 'local'],
    ['~/a', null, 'local'],
    ['git+https://x.example/a.git', 'git+https://x.example/a.git#0123', 'git'],
    ['ssh://git@x.example/o/a.git', 'ssh://git@x.example/o/a.git#0123', 'git'],
    [
      'gist:0123456789abcdef',
      'https://gist.github.com/0123456789abcdef.git#0123',
      'git',
    ],
    ['owner/a#main', 'https://codeload.github.com/owner/a/tar.gz/0123', 'git'],
    ['https://x.example/a.tgz', 'https://x.example/a.tgz#0123', 'tarball'],
  ])('%s is not a package of the registry', (range, resolved, kind) => {
    const lock = entry(`a@^1.0.0, "a@${range}"`, '1.0.0', resolved);
    expect(read(lock)).toEqual({ names: [], skipped: { [kind]: 1 } });
  });

  it('names the package of a registry URL that was put in place of a range', () => {
    const url = `${NPM}/evil/-/evil-6.6.6.tgz`;
    expect(
      read(entry(`good@^1.0.0, "good@${url}"`, '6.6.6', `${url}#0123`))
    ).toEqual({ names: ['evil@6.6.6'], skipped: {} });
  });

  it('still counts one that is only asked for by its URL', () => {
    const url = `${NPM}/a/-/a-1.0.0.tgz`;
    expect(read(entry(`"a@${url}"`, '1.0.0', `${url}#0123`))).toEqual({
      names: [],
      skipped: { tarball: 1 },
    });
  });
});

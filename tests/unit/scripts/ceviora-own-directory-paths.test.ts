// @vitest-environment node
/** ./ceviora finds its own directory whatever the path looks like and whatever CDPATH says, and says so when it cannot. */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { cleanupTemporary, SCRIPT, tmp } from './ceviora-sandbox';

afterAll(cleanupTemporary);

const root = (script: string, cwd: string, env = {}, setup = '') =>
  spawnSync(
    '/bin/bash',
    ['-c', `${setup}source -- "$1" && printf %s "$ROOT"`, 'bash', script],
    {
      cwd,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', ...env } as NodeJS.ProcessEnv,
    }
  );

function checkout(name: string) {
  const parent = tmp('cv-own-dir-');
  const dir = join(parent, name);
  mkdirSync(dir);
  copyFileSync(SCRIPT, join(dir, 'ceviora'));
  return { parent, dir };
}

it.each(['with spaces in it', '-dash', '-P', 'plain'])(
  'a directory called "%s", by a relative and by an absolute path',
  name => {
    const { parent, dir } = checkout(name);
    expect(root(`${name}/ceviora`, parent).stdout).toBe(dir);
    expect(root(join(dir, 'ceviora'), '/').stdout).toBe(dir);
  }
);

it('is not the directory of the same name that CDPATH leads to', () => {
  const { parent, dir } = checkout('same');
  const other = checkout('same');
  const r = root('same/ceviora', parent, { CDPATH: other.parent });
  expect(r.stdout).toBe(dir);
});

it('stops with a message when the directory cannot be entered', () => {
  const { dir } = checkout('gone');
  const r = root(join(dir, 'ceviora'), '/', {}, 'cd() { return 1; }; ');
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('cannot find its own directory');
  expect(r.stdout).toBe('');
});

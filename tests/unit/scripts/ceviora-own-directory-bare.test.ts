// @vitest-environment node
/** `bash ceviora`, a path without a slash: the directory of the script is the current one. */
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { cleanupTemporary, SCRIPT, tmp } from './ceviora-sandbox';

afterAll(cleanupTemporary);

it('is the current directory', () => {
  const dir = tmp('cv-bare-');
  copyFileSync(SCRIPT, join(dir, 'ceviora'));
  // `source` looks a bare name up in PATH first: only this directory is in it
  const r = spawnSync(
    '/bin/bash',
    ['--norc', '-c', 'source ceviora && printf %s "$ROOT"'],
    { cwd: dir, encoding: 'utf8', env: { PATH: '' } as NodeJS.ProcessEnv }
  );
  expect(r.stdout, r.stderr).toBe(dir);
});

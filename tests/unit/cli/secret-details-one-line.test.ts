// @vitest-environment node
// `ceviora-credentials --show-details` prints file names, which the author of a pull request chooses: a name with a line
// break must not start a line of its own, where a CI runner would read a command (`::error::`).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ceviora-details-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('a file name with a line break, an escape and a runner command stays on its line', () => {
  const name = 'a\n::error::injected\u001b[31m\u2028b.txt';
  // (the shape of a token, made here: no line of this file is one)
  writeFileSync(
    join(dir, name),
    `x = "${'gh' + 'p_'}${randomBytes(18).toString('hex')}"\n`
  );
  const run = spawnSync(
    process.execPath,
    [join(process.cwd(), 'cli/bin/ceviora-credentials.mjs'), '--show-details'],
    { cwd: dir, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } }
  );
  expect(run.status).toBe(1);
  const lines = run.stdout.split('\n');
  expect(lines.filter(l => l.includes('injected'))).toHaveLength(1);
  expect(lines.find(l => l.includes('injected'))).toMatch(
    /^\[\w+\] github-token .*b\.txt:1$/
  );
  expect(run.stdout).not.toMatch(/\u001b|\u2028|^\s*::/m);
});

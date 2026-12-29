// @vitest-environment node
/** `--help` of ceviora-check and ceviora-issues: usage and 0 on its own, and never a way for a check to end with 0. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs as parseCheck } from '../../../cli/ceviora-check.mjs';
import { parseArgs as parseIssues } from '../../../cli/lib/github-issues.mjs';

let empty: string;
beforeAll(() => {
  empty = mkdtempSync(join(tmpdir(), 'cv-help-'));
});
afterAll(() => rmSync(empty, { recursive: true, force: true }));

const run = (bin: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    [join(__dirname, '../../../cli/bin', `${bin}.mjs`), ...args],
    {
      cwd: empty,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: empty } as NodeJS.ProcessEnv,
    }
  );

describe.each(['ceviora-check', 'ceviora-issues'])('%s', bin => {
  it.each(['--help', '-h'])('%s prints the usage, exit 0', flag => {
    const r = run(bin, flag);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Usage: /);
    expect(r.stdout).toContain(bin);
    expect(r.stderr).toBe('');
  });
});

it.each([
  ['--ref', '--help'],
  ['--help', '--ref', 'main'],
  ['--dry-run', '--help'],
  ['--help', '--help'],
  ['--ref', '-h'],
])('ceviora-check %j is not a pass', (...args) => {
  const r = run('ceviora-check', ...args);
  expect(r.status).toBe(2);
  expect(r.stdout).not.toContain('Usage:');
});

it('ceviora-issues sync --help is wrong usage', () => {
  expect(run('ceviora-issues', 'sync', '--help').status).toBe(2);
});

/** The options a usage text names, and the ones the parser takes. */
const named = (text: string) =>
  [...text.matchAll(/^ {2}(--[a-z-]+)/gm)].map(m => m[1]!);
const VALUE: Record<string, string> = {
  '--fail-on': 'high',
  '--on-error': 'warn',
};

it('the usage lists every option, and each one is accepted', () => {
  const check = named(run('ceviora-check', '--help').stdout);
  expect(check).toHaveLength(12);
  for (const option of check)
    expect(() => parseCheck([option, VALUE[option] ?? 'x'])).not.toThrow(
      /unknown option --/
    );
  const issues = named(run('ceviora-issues', '--help').stdout);
  expect(issues).toHaveLength(4);
  for (const option of issues)
    expect(() => parseIssues(['sync', option, 'x'])).not.toThrow(
      /unknown option --/
    );
});

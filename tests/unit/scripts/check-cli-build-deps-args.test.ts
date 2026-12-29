/**
 * scripts/check-cli-build-deps.mjs --check-npm takes exactly one version: any other number of arguments is a usage error
 * (exit 2, "usage:" on stderr), never a pass.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'check-cli-build-deps.mjs'
);
const run = (...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

describe('check-cli-build-deps.mjs --check-npm (the number of arguments)', () => {
  it.each([[[]], [['11.5.1', 'x']], [['11.20.0', '11.20.0', '11.20.0']]])(
    'is a usage error for --check-npm with %j',
    rest => {
      const r = run('--check-npm', ...rest);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage:');
    }
  );
});

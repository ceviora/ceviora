// @vitest-environment node
/**
 * ./ceviora finds its own directory with nothing but the shell. It used `dirname`: where that is missing, `cd ""` was
 * "stay here" in bash 5.2 and is an error in bash 5.3, so the first public CI run did not reach "Docker is not installed".
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanupTemporary, sandbox } from './ceviora-sandbox';

afterAll(cleanupTemporary);

describe('its own directory', () => {
  // bash 5.3 refuses `cd ""`, which older ones take as "stay here"; this makes every version refuse it
  const STRICT_CD = '() { [ -n "$1" ] || return 1; builtin cd "$@"; }';
  const start = (args: string[], cwd: string, env: Record<string, string>) =>
    spawnSync('/bin/bash', args, {
      cwd,
      encoding: 'utf8',
      env: { 'BASH_FUNC_cd%%': STRICT_CD, ...env } as NodeJS.ProcessEnv,
    });

  it('is found without any other command, from any directory', () => {
    const sb = sandbox();
    const env = {
      PATH: '/nonexistent',
      HOME: sb.dir,
      CEVIORA_DEMO_HOME: sb.home,
    };
    const demo = ['demo', '--lang', 'en'];
    for (const [script, cwd] of [
      [join(sb.checkout, 'ceviora'), sb.dir],
      ['./ceviora', sb.checkout],
      ['ceviora', sb.checkout],
      ['../checkout/ceviora', sb.checkout],
    ] as const) {
      const r = start([script, ...demo], cwd, env);
      expect(r.stderr, script).toContain('Docker is not installed');
      expect(r.stderr, script).not.toContain('its own directory');
    }
  });

  it('is the directory of the script, not the current one', () => {
    const sb = sandbox();
    const print = `source "$1" && printf %s "$ROOT"`;
    for (const [script, cwd] of [
      [join(sb.checkout, 'ceviora'), sb.dir],
      ['./ceviora', sb.checkout],
      ['../checkout/ceviora', sb.checkout],
    ] as const)
      expect(
        start(['-c', print, 'bash', script], cwd, { PATH: '/usr/bin:/bin' })
          .stdout,
        script
      ).toBe(sb.checkout);
  });
});

// @vitest-environment node
/**
 * scripts/lib/dev-env-file.sh (sourced by start-dev.sh and reset-dev.sh): the .env a hard reset writes has random
 * hex passwords (no placeholder left, no fixed value), the URL carries the app password, and the file is 600.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LIB = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'lib',
  'dev-env-file.sh'
);

function parse(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return out;
}

describe('write_fresh_dev_env', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dev-env-file-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string) =>
    spawnSync('bash', ['-c', `set -eu; source "${LIB}"; ${script}`], {
      cwd: dir,
      encoding: 'utf8',
    });

  it('writes random hex secrets, no placeholder, the app password in DATABASE_URL, mode 600 even under umask 0002', () => {
    const r = run('umask 0002; write_fresh_dev_env');
    expect(r.status).toBe(0);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text).not.toContain('__GENERATED_');
    const env = parse(join(dir, '.env'));
    expect(env.CEVIORA_APP_DB_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
    expect(env.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
    expect(env.JWT_SECRET).toMatch(/^[0-9a-f]{96}$/);
    expect(env.POSTGRES_PASSWORD).not.toBe(env.CEVIORA_APP_DB_PASSWORD);
    expect(env.DATABASE_URL).toContain(
      `postgresql://ceviora_app:${env.CEVIORA_APP_DB_PASSWORD}@localhost:35433/ceviora_dev`
    );
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });

  it('writes different secrets on every call', () => {
    run('write_fresh_dev_env');
    const first = parse(join(dir, '.env'));
    run('write_fresh_dev_env');
    const second = parse(join(dir, '.env'));
    expect(second.CEVIORA_APP_DB_PASSWORD).not.toBe(
      first.CEVIORA_APP_DB_PASSWORD
    );
    expect(second.POSTGRES_PASSWORD).not.toBe(first.POSTGRES_PASSWORD);
    expect(second.JWT_SECRET).not.toBe(first.JWT_SECRET);
  });

  it('writes nothing when a value cannot be generated', () => {
    const r = run('random_hex() { return 1; }; write_fresh_dev_env');
    expect(r.status).not.toBe(0);
    expect(() => statSync(join(dir, '.env'))).toThrow();
  });
});

describe('random_hex', () => {
  it('prints 2 characters of hex per byte', () => {
    const r = spawnSync('bash', ['-c', `source "${LIB}"; random_hex 8`], {
      encoding: 'utf8',
    });
    expect(r.stdout).toMatch(/^[0-9a-f]{16}$/);
  });
});

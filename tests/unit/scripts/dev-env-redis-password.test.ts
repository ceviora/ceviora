// @vitest-environment node
/**
 * ensure_redis_password (scripts/lib/dev-env-file.sh, called by start-dev.sh): an existing .env without a
 * REDIS_PASSWORD gets a random one appended; an existing value is kept; nothing is printed to stdout/stderr
 * except a fixed notice. A fresh .env (write_fresh_dev_env) carries a random REDIS_PASSWORD too.
 */
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import {
  chmodSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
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

/** Runs ensure_redis_password in `cwd` (the directory that holds the .env). `binDir` replaces PATH when given. */
function runEnsure(
  cwd: string,
  extraEnv: Record<string, string> = {},
  binDir?: string
) {
  return spawnSync(
    binDir ? join(binDir, 'bash') : 'bash',
    ['-c', `set -eu; source "${LIB}"; ensure_redis_password`],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: binDir ?? process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        ...extraEnv,
      },
    }
  );
}

/** The REDIS_PASSWORD= lines of cwd/.env. */
function redisLinesOf(cwd: string): string[] {
  return readFileSync(join(cwd, '.env'), 'utf8')
    .split('\n')
    .filter(l => l.startsWith('REDIS_PASSWORD='));
}

describe('REDIS_PASSWORD in the dev .env', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dev-env-redis-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string) =>
    spawnSync('bash', ['-c', `set -eu; source "${LIB}"; ${script}`], {
      cwd: dir,
      encoding: 'utf8',
    });
  const values = () =>
    readFileSync(join(dir, '.env'), 'utf8')
      .split('\n')
      .filter(l => l.startsWith('REDIS_PASSWORD='))
      .map(l => l.slice('REDIS_PASSWORD='.length));

  it('adds a random hex password to a .env that has none, without printing it', () => {
    writeFileSync(join(dir, '.env'), 'JWT_SECRET=abc\n', { mode: 0o600 });
    const r = run('ensure_redis_password');
    expect(r.status).toBe(0);
    const v = values();
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^[0-9a-f]{48}$/);
    expect(r.stdout + r.stderr).not.toContain(v[0]);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('JWT_SECRET=abc');
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });

  it('replaces an empty REDIS_PASSWORD= line instead of leaving it to shadow the new one', () => {
    writeFileSync(join(dir, '.env'), 'A=1\nREDIS_PASSWORD=\nB=2\n');
    expect(run('ensure_redis_password').status).toBe(0);
    const v = values();
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^[0-9a-f]{48}$/);
  });

  it('keeps an existing value', () => {
    writeFileSync(join(dir, '.env'), 'REDIS_PASSWORD=keep-me\n');
    expect(run('ensure_redis_password').status).toBe(0);
    expect(values()).toEqual(['keep-me']);
  });

  it('does nothing when there is no .env', () => {
    const r = run('ensure_redis_password');
    expect(r.status).toBe(0);
    expect(() => readFileSync(join(dir, '.env'))).toThrow();
  });

  it('write_fresh_dev_env includes a random REDIS_PASSWORD (no placeholder left)', () => {
    expect(run('write_fresh_dev_env').status).toBe(0);
    const v = values();
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^[0-9a-f]{48}$/);
    expect(readFileSync(join(dir, '.env'), 'utf8')).not.toContain(
      '__GENERATED_'
    );
  });
});

describe('ensure_redis_password: edge cases', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dev-env-redis-edge-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const env = (path = join(dir, '.env')) => path;
  const run = (extraEnv: Record<string, string> = {}) =>
    spawnSync(
      'bash',
      ['-c', `set -eu; source "${LIB}"; ensure_redis_password`],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          ...extraEnv,
        },
      }
    );
  const read = () => readFileSync(env(), 'utf8');
  const redisLines = () =>
    read()
      .split('\n')
      .filter(l => l.startsWith('REDIS_PASSWORD='));
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const HEX48 = /^[0-9a-f]{48}$/;

  it('adds a newline first when the last line has none, leaving the existing lines unchanged', () => {
    writeFileSync(env(), 'A=1\nB=2');
    const r = run();
    expect(r.status).toBe(0);
    const lines = read().split('\n');
    expect(lines.slice(0, 2)).toEqual(['A=1', 'B=2']);
    expect(redisLines()).toHaveLength(1);
    expect(redisLines()[0].slice('REDIS_PASSWORD='.length)).toMatch(HEX48);
  });

  it.each([
    ['whitespace only', 'REDIS_PASSWORD=   \n'],
    ['CR only', 'REDIS_PASSWORD=\r\n'],
    ['empty quotes', 'REDIS_PASSWORD=""\n'],
    [
      'a real value followed by an empty duplicate',
      'REDIS_PASSWORD=real\nREDIS_PASSWORD=\n',
    ],
  ])('treats %s as unset', (_name, body) => {
    writeFileSync(env(), `A=1\n${body}`);
    expect(run().status).toBe(0);
    expect(read()).toContain('A=1\n');
    expect(redisLines()).toHaveLength(1);
    expect(redisLines()[0].slice('REDIS_PASSWORD='.length)).toMatch(HEX48);
  });

  it('replaces a published value (denylist by sha256) without printing either value', () => {
    const old = 'published-value-for-test';
    writeFileSync(env(), `A=1\nREDIS_PASSWORD=${old}\n`);
    const r = run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha(old) });
    expect(r.status).toBe(0);
    const lines = redisLines();
    expect(lines).toHaveLength(1);
    const fresh = lines[0].slice('REDIS_PASSWORD='.length);
    expect(fresh).toMatch(HEX48);
    expect(read()).not.toContain(old);
    expect(r.stdout + r.stderr).not.toContain(old);
    expect(r.stdout + r.stderr).not.toContain(fresh);
    expect(r.stderr).toContain('published in this repository');
  });

  it('keeps a value that is not on the denylist', () => {
    writeFileSync(env(), 'REDIS_PASSWORD=mine\n');
    expect(
      run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('other') }).status
    ).toBe(0);
    expect(redisLines()).toEqual(['REDIS_PASSWORD=mine']);
  });

  it('stops without generating when REDIS_URL carries a password and REDIS_PASSWORD is unset', () => {
    writeFileSync(env(), 'REDIS_URL="redis://:from-url@localhost:36379"\n');
    const r = run();
    expect(r.status).not.toBe(0);
    expect(read()).toBe('REDIS_URL="redis://:from-url@localhost:36379"\n');
    expect(r.stdout + r.stderr).not.toContain('from-url');
    expect(r.stderr).toContain('REDIS_PASSWORD');
  });

  it('accepts a REDIS_URL password when REDIS_PASSWORD is set', () => {
    writeFileSync(
      env(),
      'REDIS_URL=redis://:same@localhost:1\nREDIS_PASSWORD=same\n'
    );
    expect(run().status).toBe(0);
    expect(redisLines()).toEqual(['REDIS_PASSWORD=same']);
  });

  it('stops when REDIS_URL carries a published password', () => {
    writeFileSync(
      env(),
      'REDIS_URL=redis://:pub@localhost:1\nREDIS_PASSWORD=x\n'
    );
    const r = run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('pub') });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain('pub@');
  });

  it('sets mode 0600 after an append and when nothing needed changing', () => {
    writeFileSync(env(), 'A=1\n', { mode: 0o644 });
    chmodSync(env(), 0o644);
    expect(run().status).toBe(0);
    expect(statSync(env()).mode & 0o777).toBe(0o600);
    chmodSync(env(), 0o644);
    expect(run().status).toBe(0);
    expect(statSync(env()).mode & 0o777).toBe(0o600);
  });
});

describe('tracked Redis config files hold no password', () => {
  const ROOT = join(__dirname, '..', '..', '..');
  const FORBIDDEN =
    /^\s*(requirepass|masterauth|sentinel\s+auth-pass\s+\S+)\s+\S+/im;

  it.each(['config/redis.conf'])(
    '%s has no requirepass / masterauth / sentinel auth-pass with a value',
    file => {
      expect(readFileSync(join(ROOT, file), 'utf8')).not.toMatch(FORBIDDEN);
    }
  );
});

describe('ensure_redis_password: dotenv reading, fail-closed, and the dollar sign', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dev-env-redis-r2-'));
  });
  afterEach(() => {
    try {
      chmodSync(join(dir, '.env'), 0o600);
    } catch {
      // no .env
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const envPath = () => join(dir, '.env');
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const OLD = 'published-value-for-test';
  const HEX48 = /^[0-9a-f]{48}$/;
  const run = (extraEnv: Record<string, string> = {}, binDir?: string) =>
    runEnsure(
      dir,
      { CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha(OLD), ...extraEnv },
      binDir
    );
  const lines = () => redisLinesOf(dir);

  it('stops on a quoted REDIS_URL with a published password and a trailing comment', () => {
    const body = `REDIS_URL="redis://:${OLD}@localhost:36379"  # comment\nREDIS_PASSWORD=x\n`;
    writeFileSync(envPath(), body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readFileSync(envPath(), 'utf8')).toBe(body);
    expect(r.stdout + r.stderr).not.toContain(OLD);
  });

  it.each([
    ['an unquoted value with a comment', `REDIS_PASSWORD=${OLD}  # c\n`],
    ['a quoted value with a comment', `REDIS_PASSWORD="${OLD}" # c\n`],
    ['a single-quoted value', `REDIS_PASSWORD='${OLD}'\n`],
  ])('replaces a published value in %s', (_n, body) => {
    writeFileSync(envPath(), `A=1\n${body}`);
    const r = run();
    expect(r.status).toBe(0);
    expect(lines()).toHaveLength(1);
    expect(lines()[0].slice('REDIS_PASSWORD='.length)).toMatch(HEX48);
    expect(readFileSync(envPath(), 'utf8')).not.toContain(OLD);
    expect(r.stdout + r.stderr).not.toContain(OLD);
  });

  it('treats a value that is only a comment as unset, and keeps a value followed by a comment', () => {
    writeFileSync(envPath(), 'REDIS_PASSWORD= # nothing\n');
    expect(run().status).toBe(0);
    expect(lines()[0].slice('REDIS_PASSWORD='.length)).toMatch(HEX48);
    writeFileSync(envPath(), 'REDIS_PASSWORD=keep  # note\n');
    expect(run().status).toBe(0);
    expect(lines()).toEqual(['REDIS_PASSWORD=keep  # note']);
  });

  it('stops when the password in REDIS_URL differs from REDIS_PASSWORD, and accepts a percent-encoded equal one', () => {
    const body = 'REDIS_URL=redis://:aaa@localhost:1\nREDIS_PASSWORD=bbb\n';
    writeFileSync(envPath(), body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readFileSync(envPath(), 'utf8')).toBe(body);
    expect(r.stdout + r.stderr).not.toMatch(/aaa|bbb/);
    writeFileSync(
      envPath(),
      'REDIS_URL=redis://:a%2Fb@localhost:1\nREDIS_PASSWORD=a/b\n'
    );
    expect(run().status).toBe(0);
  });

  it.each([
    ['an unquoted dollar sign', 'REDIS_PASSWORD=ab$cd\n'],
    ['a single-quoted dollar sign', "REDIS_PASSWORD='ab$cd'\n"],
    ['an unquoted hash', 'REDIS_PASSWORD=ab#cd\n'],
    ['a double-quoted hash', 'REDIS_PASSWORD="ab#cd"\n'],
  ])('stops on %s and leaves .env unchanged', (_n, body) => {
    writeFileSync(envPath(), body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readFileSync(envPath(), 'utf8')).toBe(body);
    expect(r.stdout + r.stderr).not.toMatch(/ab.cd/);
    expect(r.stderr).toContain('must not contain');
    expect(r.stderr).not.toContain('single quotes');
  });

  it('replaces a published value written with export, leaving no old line', () => {
    writeFileSync(envPath(), `A=1\nexport REDIS_PASSWORD=${OLD}\n`);
    const r = run();
    expect(r.status).toBe(0);
    const text = readFileSync(envPath(), 'utf8');
    expect(text).not.toContain(OLD);
    expect(text).not.toContain('export REDIS_PASSWORD');
    expect(lines()).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain(OLD);
  });

  it('reads an exported REDIS_URL password too', () => {
    const body = `export REDIS_URL=redis://:${OLD}@localhost:1\nREDIS_PASSWORD=x\n`;
    writeFileSync(envPath(), body);
    expect(run().status).not.toBe(0);
    expect(readFileSync(envPath(), 'utf8')).toBe(body);
  });

  it.skipIf(process.getuid?.() === 0)(
    'returns non-zero and leaves .env alone when .env cannot be read',
    () => {
      writeFileSync(envPath(), 'A=1\n');
      chmodSync(envPath(), 0o000);
      const r = run();
      expect(r.status).not.toBe(0);
      chmodSync(envPath(), 0o600);
      expect(readFileSync(envPath(), 'utf8')).toBe('A=1\n');
    }
  );

  it('fails closed when neither sha256sum nor shasum is available', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const tool of [
      'bash',
      'grep',
      'tail',
      'mktemp',
      'mv',
      'chmod',
      'rm',
      'openssl',
    ]) {
      const found = spawnSync('bash', ['-c', `command -v ${tool}`], {
        encoding: 'utf8',
      }).stdout.trim();
      if (found) symlinkSync(found, join(bin, tool));
    }
    writeFileSync(envPath(), 'REDIS_PASSWORD=mine\n');
    const r = run({}, bin);
    expect(r.status).not.toBe(0);
    expect(readFileSync(envPath(), 'utf8')).toBe('REDIS_PASSWORD=mine\n');
    expect(r.stderr).toContain('sha256sum or shasum');
  });
});

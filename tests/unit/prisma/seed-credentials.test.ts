// @vitest-environment node
/**
 * The seed scripts take their passwords from SEED_ADMIN_PASSWORD / SEED_USER_PASSWORD, or from a generated dotenv file
 * at the repository root (mode 600), never from a literal in the source.
 */
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, relative, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SEED_CREDENTIALS_FILE,
  resolveSeedPasswords,
} from '../../../prisma/seed-credentials';

const ROOT = resolve(__dirname, '..', '..', '..');
const SEEDS = ['seed.ts', 'seed-auth.ts', 'seed-users-fix.ts'];

describe.each(SEEDS)('prisma/%s', name => {
  const src = readFileSync(join(ROOT, 'prisma', name), 'utf8');

  it('hashes no string literal', () => {
    expect(src).not.toMatch(/bcrypt\.hash\(\s*['"`]/);
  });

  it('gets its passwords from resolveSeedPasswords()', () => {
    expect(src).toContain('resolveSeedPasswords()');
  });
});

describe('where the generated values are kept', () => {
  it('is .env.seed.local at the repository root, whatever the working directory', () => {
    expect(SEED_CREDENTIALS_FILE).toBe(join(ROOT, '.env.seed.local'));
  });

  it('is ignored by git', () => {
    // check-ignore exits 0 when the path is ignored (and 1 otherwise, which makes execFileSync throw)
    expect(() =>
      execFileSync('git', ['check-ignore', '-q', '.env.seed.local'], {
        cwd: ROOT,
      })
    ).not.toThrow();
  });

  it('is excluded from the docker build context', () => {
    const patterns = readFileSync(join(ROOT, '.dockerignore'), 'utf8')
      .split('\n')
      .map(l => l.trim());
    expect(patterns).toContain('.env.*');
    expect(patterns).not.toContain('!.env.seed.local');
  });

  it('is not under the Playwright output directory', () => {
    const config = readFileSync(join(ROOT, 'playwright.config.ts'), 'utf8');
    const outputDir = /outputDir:\s*'([^']+)'/.exec(config)?.[1];
    expect(outputDir).toBeTruthy();
    const rel = relative(resolve(ROOT, outputDir!), SEED_CREDENTIALS_FILE);
    expect(rel.startsWith('..')).toBe(true);
  });
});

describe('resolveSeedPasswords', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'seed-cred-'));
    file = join(dir, '.env.seed.local');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const parse = (path: string) =>
    Object.fromEntries(
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
    );

  it('uses the environment values and writes nothing', () => {
    const log = vi.fn();
    const result = resolveSeedPasswords(
      { SEED_ADMIN_PASSWORD: 'adm-env', SEED_USER_PASSWORD: 'usr-env' },
      file,
      log
    );
    expect(result).toEqual({ admin: 'adm-env', user: 'usr-env' });
    expect(existsSync(file)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('generates random values into a mode-600 dotenv file and never logs them', () => {
    const log = vi.fn();
    const result = resolveSeedPasswords({}, file, log);
    expect(result.admin.length).toBeGreaterThanOrEqual(20);
    expect(result.admin).not.toBe(result.user);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(parse(file)).toEqual({
      SEED_ADMIN_PASSWORD: result.admin,
      SEED_USER_PASSWORD: result.user,
    });
    const logged = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(logged).not.toContain(result.admin);
    expect(logged).not.toContain(result.user);
    expect(logged).toContain(file);
    expect(logged).toContain('2 generated');
  });

  it('reuses the file silently when nothing new is needed', () => {
    const first = resolveSeedPasswords({}, file, vi.fn());
    const log = vi.fn();
    const second = resolveSeedPasswords(
      { SEED_ADMIN_PASSWORD: '   ', SEED_USER_PASSWORD: '' },
      file,
      log
    );
    expect(second).toEqual(first);
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps an environment value out of the file', () => {
    const log = vi.fn();
    const result = resolveSeedPasswords(
      { SEED_ADMIN_PASSWORD: 'adm-1' },
      file,
      log
    );
    expect(result.admin).toBe('adm-1');
    const saved = parse(file);
    expect(saved).toEqual({ SEED_USER_PASSWORD: result.user });
    expect(readFileSync(file, 'utf8')).not.toContain('adm-1');
    expect(String(log.mock.calls[0][0])).toContain('1 generated, 0 reused');
  });

  it('keeps the earlier keys and says what it reused', () => {
    writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
    const log = vi.fn();
    const result = resolveSeedPasswords({}, file, log);
    expect(result.admin).toBe('earlier-admin');
    expect(parse(file)).toEqual({
      SEED_ADMIN_PASSWORD: 'earlier-admin',
      SEED_USER_PASSWORD: result.user,
    });
    expect(String(log.mock.calls[0][0])).toContain('1 generated, 1 reused');
  });

  it('tightens an existing 644 file to 600', () => {
    writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
    chmodSync(file, 0o644);
    resolveSeedPasswords({}, file, vi.fn());
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('tightens a reused 644 file to 600 when both keys are already there', () => {
    writeFileSync(
      file,
      'SEED_ADMIN_PASSWORD=earlier-admin\nSEED_USER_PASSWORD=earlier-user\n'
    );
    chmodSync(file, 0o644);
    const log = vi.fn();
    const result = resolveSeedPasswords({}, file, log);
    expect(result).toEqual({ admin: 'earlier-admin', user: 'earlier-user' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(log).not.toHaveBeenCalled();
  });

  it('reports only the count of lines it drops (quoted values), never the values', () => {
    writeFileSync(
      file,
      'SEED_ADMIN_PASSWORD="quoted value"\nSEED_USER_PASSWORD=plain-user\n'
    );
    const log = vi.fn();
    const result = resolveSeedPasswords({}, file, log);
    const logged = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(logged).toContain('1 line(s)');
    expect(logged).not.toContain('quoted value');
    expect(logged).not.toContain(result.admin);
    expect(result.user).toBe('plain-user');
  });

  it('refuses a symbolic link and leaves its target alone', () => {
    const target = join(dir, 'target');
    writeFileSync(target, 'untouched\n');
    symlinkSync(target, file);
    expect(() => resolveSeedPasswords({}, file, vi.fn())).toThrow(
      /regular file/
    );
    expect(readFileSync(target, 'utf8')).toBe('untouched\n');
  });

  it.each([
    ['null', 'null'],
    ['an array', '["a","b"]'],
    ['broken JSON', '{"SEED_ADMIN_PASSWORD": '],
    ['binary noise', '\u0000\u0001=\n==\n'],
  ])('treats %s as an empty file', (_label, content) => {
    writeFileSync(file, content);
    const result = resolveSeedPasswords({}, file, vi.fn());
    expect(result.admin.length).toBeGreaterThanOrEqual(20);
    expect(parse(file)).toEqual({
      SEED_ADMIN_PASSWORD: result.admin,
      SEED_USER_PASSWORD: result.user,
    });
  });

  it('leaves no temporary file behind', () => {
    resolveSeedPasswords({}, file, vi.fn());
    expect(readdirSync(dir)).toEqual(['.env.seed.local']);
  });
});

// @vitest-environment node
/**
 * ensure_redis_password, follow-ups: an allow-list of characters (TPA-14), the guidance text (TPA-13), the
 * "KEY = value" / "KEY: value" line forms (TPA-15 / SEC-11), and the order of the denylist check (CRO-10).
 */
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
const HEX48 = /^[0-9a-f]{48}$/;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const valueOf = (line: string) => line.split('=').slice(1).join('=');

describe('ensure_redis_password: allow-list, line forms, denylist order', () => {
  let dir: string;
  const envPath = () => join(dir, '.env');
  const read = () => readFileSync(envPath(), 'utf8');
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
  const passwordLines = () =>
    read()
      .split('\n')
      .filter(l => /^\s*(export\s+)?REDIS_PASSWORD\s*[=:]/.test(l));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dev-env-redis-more-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['a backslash', 'ab\\cd'],
    ['a double quote inside single quotes', "'ab\"cd'"],
    ['a single quote inside double quotes', '"ab\'cd"'],
    ['a backtick', 'ab`cd'],
    ['a space inside quotes', '"ab cd"'],
    ['a percent sign', 'ab%cd'],
  ])('stops on %s, leaves .env unchanged and prints no value', (_n, value) => {
    const body = `REDIS_PASSWORD=${value}\n`;
    writeFileSync(envPath(), body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(read()).toBe(body);
    expect(r.stdout + r.stderr).not.toMatch(/ab.{1,2}cd/);
    expect(r.stderr).toContain(
      '英数字と `_.~+/=-` 以外は使わない（compose・Next・dotenv で読み方が違う）。行を消せば乱数で作り直す'
    );
    expect(r.stderr).toContain('REDIS_URL に password があればそれも外す');
  });

  it('keeps a value made of the allowed characters only', () => {
    writeFileSync(envPath(), 'REDIS_PASSWORD=aZ09_.~+/=-x\n');
    expect(run().status).toBe(0);
    expect(read()).toBe('REDIS_PASSWORD=aZ09_.~+/=-x\n');
  });

  it('replaces a published value with a random one before the character check', () => {
    writeFileSync(envPath(), 'REDIS_PASSWORD=pub`lished\n');
    const r = run({
      CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('pub`lished'),
    });
    expect(r.status).toBe(0);
    expect(read()).not.toContain('pub`lished');
    expect(passwordLines()).toHaveLength(1);
    expect(valueOf(passwordLines()[0])).toMatch(HEX48);
  });

  it.each([
    ['REDIS_URL = redis://:pubvalue@localhost:1'],
    ['REDIS_URL: redis://:pubvalue@localhost:1'],
    ['REDIS_URL : "redis://:pubvalue@localhost:1"'],
  ])('stops on a published password in "%s"', line => {
    const body = `${line}\nREDIS_PASSWORD=x\n`;
    writeFileSync(envPath(), body);
    const r = run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('pubvalue') });
    expect(r.status).not.toBe(0);
    expect(read()).toBe(body);
    expect(r.stdout + r.stderr).not.toContain('pubvalue');
  });

  it.each([
    ['REDIS_PASSWORD = pubvalue'],
    ['REDIS_PASSWORD : pubvalue'],
    ['REDIS_PASSWORD: pubvalue'],
    ['export REDIS_PASSWORD = pubvalue'],
  ])(
    'replaces a published value written as "%s", leaving no old line',
    line => {
      writeFileSync(envPath(), `A=1\n${line}\n`);
      const r = run({
        CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('pubvalue'),
      });
      expect(r.status).toBe(0);
      expect(read()).not.toContain('pubvalue');
      expect(read()).toContain('A=1\n');
      expect(passwordLines()).toEqual([
        expect.stringMatching(/^REDIS_PASSWORD=[0-9a-f]{48}$/),
      ]);
      expect(r.stdout + r.stderr).not.toContain('pubvalue');
    }
  );

  it('applies the character check to the spaced form too', () => {
    const body = 'REDIS_PASSWORD = ab\\cd\n';
    writeFileSync(envPath(), body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(read()).toBe(body);
  });

  it('replaces a published value that contains $ and # (CRO-10)', () => {
    writeFileSync(envPath(), 'REDIS_PASSWORD=ab$c#d\n');
    const r = run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('ab$c#d') });
    expect(r.status).toBe(0);
    expect(read()).not.toContain('ab$c#d');
    expect(valueOf(passwordLines()[0])).toMatch(HEX48);
  });

  it('replaces a published value on a line with leading whitespace (CRO-10)', () => {
    writeFileSync(envPath(), 'A=1\n   REDIS_PASSWORD=pubvalue\n');
    const r = run({ CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256: sha('pubvalue') });
    expect(r.status).toBe(0);
    expect(read()).not.toContain('pubvalue');
    expect(passwordLines()).toHaveLength(1);
    expect(passwordLines()[0]).toMatch(/^REDIS_PASSWORD=[0-9a-f]{48}$/);
  });
});

/**
 * ceviora-credentials --history must not use the network: a partial clone is refused (git would fetch the missing objects
 * from the remote), and no object is added to the clone by the refusal.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = join(
  __dirname,
  '..',
  '..',
  '..',
  'cli',
  'bin',
  'ceviora-credentials.mjs'
);

describe('ceviora-credentials --history and partial clones', () => {
  let base: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const counts = (cwd: string) => git(cwd, 'count-objects', '-v');

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cred-partial-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const makeSource = () => {
    const src = join(base, 'src');
    mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    git(src, 'config', 'user.email', 'test@example.invalid');
    git(src, 'config', 'user.name', 'test');
    git(src, 'config', 'uploadpack.allowFilter', 'true');
    git(src, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    writeFileSync(join(src, 'a.txt'), 'one\n');
    git(src, 'add', '.');
    git(src, 'commit', '-q', '-m', 'one');
    writeFileSync(join(src, 'a.txt'), 'two\n');
    git(src, 'commit', '-q', '-am', 'two');
    return src;
  };
  const scan = (cwd: string) =>
    spawnSync('node', [BIN, '--history'], { cwd, encoding: 'utf8' });

  it('refuses a partial clone (exit 2) and fetches no object', () => {
    const src = makeSource();
    const dst = join(base, 'clone');
    execFileSync(
      'git',
      ['clone', '-q', '--filter=blob:none', `file://${src}`, dst],
      {
        stdio: 'pipe',
      }
    );
    const before = counts(dst);
    const r = scan(dst);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('partial clone');
    expect(counts(dst)).toBe(before);
  });

  it('accepts a full clone', () => {
    const src = makeSource();
    const dst = join(base, 'full');
    execFileSync('git', ['clone', '-q', `file://${src}`, dst], {
      stdio: 'pipe',
    });
    expect(scan(dst).status).toBe(0);
  });
});

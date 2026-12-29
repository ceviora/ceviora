import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildRequest, main, parseArgs } from '../../../cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

const LOCK = readFileSync(
  join(resolve('tests/fixtures/cargo-lockfiles'), 'v4', 'Cargo.lock'),
  'utf8'
);
const REPLACING = `[source.crates-io]\nreplace-with = "corp"\n`;

function setup(config: ((dir: string) => void) | null) {
  const dir = tempDir('ceviora-cfg-');
  const home = tempDir('ceviora-cfg-home-');
  writeFileSync(join(dir, 'Cargo.lock'), LOCK);
  mkdirSync(join(dir, '.cargo'));
  config?.(dir);
  return { dir, home };
}
const conf = (dir: string, name = 'config.toml') => join(dir, '.cargo', name);
const build = (s: { dir: string; home: string }, args: string[] = []) =>
  buildRequest(
    parseArgs(
      ['--ref', 'main', '--lockfile', join(s.dir, 'Cargo.lock'), ...args],
      {}
    ),
    s.dir,
    { CARGO_HOME: s.home },
    () => {}
  );

describe('Cargo config include', () => {
  it.each([
    ['the array form', 'include = ["x.toml"]\n'],
    ['the string form', 'include = "x.toml"\n'],
    ['a key with spaces', '  include   = [{ path = "x.toml" }]\n'],
  ])(
    'stops at %s, even when the included file has no replace-with',
    (_l, text) => {
      const s = setup(d => {
        writeFileSync(conf(d), text);
        writeFileSync(conf(d, 'x.toml'), 'build.jobs = 2\n');
      });
      expect(() => build(s)).toThrow(/includes other config files \(include\)/);
      expect(() => build(s)).toThrow(/--crates-io-mirror/);
    }
  );

  it.each([
    ['a flag inside a value', '[target.x]\nrustflags = ["-include", "a"]\n'],
    [
      'the word inside a value',
      'description = "include = nothing"\n[x]\nnote = "we include this"\n',
    ],
    ['a commented key', '# include = ["x.toml"]\n'],
  ])('does not stop at %s', (_l, text) => {
    const s = setup(d => writeFileSync(conf(d), text));
    expect(build(s).components.length).toBeGreaterThan(0);
  });

  it('passes with --crates-io-mirror', () => {
    const s = setup(d => writeFileSync(conf(d), 'include = ["x.toml"]\n'));
    expect(build(s, ['--crates-io-mirror']).components.length).toBeGreaterThan(
      0
    );
  });
});

describe('Cargo config that cannot be read, and links', () => {
  const cannot = /cannot read .* to see whether Cargo replaces crates\.io/;

  it('cannot be read: a FIFO (skipped where mkfifo is missing)', ctx => {
    let made = false;
    const s = setup(d => {
      try {
        execFileSync('mkfifo', [conf(d)]);
        made = true;
      } catch {
        made = false;
      }
    });
    if (!made) ctx.skip();
    expect(() => build(s)).toThrow(cannot);
  });

  it('cannot be read: a symlink to /dev/zero', () => {
    const s = setup(d => symlinkSync('/dev/zero', conf(d)));
    expect(() => build(s)).toThrow(cannot);
  });

  it('cannot be read: a symlink loop', () => {
    const s = setup(d => {
      symlinkSync(conf(d, 'b'), conf(d));
      symlinkSync(conf(d), conf(d, 'b'));
    });
    expect(() => build(s)).toThrow(cannot);
  });

  it.skipIf(process.getuid?.() === 0)('cannot be read: a mode 0 file', () => {
    const s = setup(d => {
      writeFileSync(conf(d), '# nothing\n');
      chmodSync(conf(d), 0);
    });
    expect(() => build(s)).toThrow(cannot);
  });

  it('stops at a symlink to a file that has replace-with', () => {
    const s = setup(d => {
      writeFileSync(conf(d, 'real'), REPLACING);
      symlinkSync(conf(d, 'real'), conf(d));
    });
    expect(() => build(s)).toThrow(/Cargo replaces a source/);
  });

  it('does not stop at a dangling symlink', () => {
    const s = setup(d => symlinkSync(join(d, 'missing'), conf(d)));
    expect(build(s).components.length).toBeGreaterThan(0);
  });
});

describe('main with a stopping config', () => {
  it('exits 2, prints nothing to stdout and never calls fetch, also with --dry-run', async () => {
    const s = setup(d => writeFileSync(conf(d), REPLACING));
    const fetchImpl = vi.fn();
    const out = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const err = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      for (const extra of [['--dry-run'], []]) {
        const code = await main(
          ['--lockfile', join(s.dir, 'Cargo.lock'), '--ref', 'main', ...extra],
          {
            CARGO_HOME: s.home,
            CEVIORA_URL: 'https://ceviora.example',
            CEVIORA_TOKEN: `cvr_test_x`,
          },
          fetchImpl as unknown as typeof fetch
        );
        expect(code).toBe(2);
      }
      expect(out).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

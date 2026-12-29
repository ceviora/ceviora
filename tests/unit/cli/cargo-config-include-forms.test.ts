import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

const LOCK = readFileSync(
  join(resolve('tests/fixtures/cargo-lockfiles'), 'v4', 'Cargo.lock'),
  'utf8'
);
const BOM = '\uFEFF';

function build(config: string) {
  const dir = tempDir('ceviora-inc-');
  writeFileSync(join(dir, 'Cargo.lock'), LOCK);
  mkdirSync(join(dir, '.cargo'));
  writeFileSync(join(dir, '.cargo', 'config.toml'), config);
  return () =>
    buildRequest(
      parseArgs(['--ref', 'main', '--lockfile', join(dir, 'Cargo.lock')], {}),
      dir,
      { CARGO_HOME: tempDir('ceviora-inc-home-') },
      () => {}
    );
}

describe('Cargo config: the forms of include that stop the check', () => {
  it.each([
    ['an array of tables', '[[include]]\npath = "corp.toml"\n'],
    ['an array of tables with spaces', '[[ include ]]\npath = "corp.toml"\n'],
    ['a double-quoted key', '"include" = ["corp.toml"]\n'],
    ['a single-quoted key', "'include' = ['corp.toml']\n"],
    ['a byte order mark before the key', `${BOM}include = ["corp.toml"]\n`],
    ['the plain array', 'include = ["corp.toml"]\n'],
    ['CRLF line ends', '# c\r\ninclude = ["corp.toml"]\r\n'],
  ])('stops at %s', (_l, text) => {
    expect(build(text)).toThrow(/includes other config files \(include\)/);
  });

  it('still stops at a replace-with in a file that starts with a byte order mark', () => {
    expect(build(`${BOM}[source.crates-io]\nreplace-with = "corp"\n`)).toThrow(
      /Cargo replaces a source/
    );
  });

  it.each([
    ['a flag in a value', 'rustflags = ["-include", "a"]\n'],
    ['the key text in a value', 'x = "include = nothing"\n'],
    ['the word in a value', 'x = "we include this"\n'],
    ['a comment', '# include = []\n'],
    ['a longer key', 'included = 1\n'],
    ['a key that ends with the word', 'my-include = 1\n'],
    ['mismatched quotes', '"include\' = 1\n'],
  ])('does not stop at %s', (_l, text) => {
    expect(build(text)().components.length).toBeGreaterThan(0);
  });
});

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRequest,
  parseArgs,
  storedCrateName,
} from '../../../cli/ceviora-check.mjs';
import { LockfileError, parseCargoLock } from '../../../cli/lib/lockfile.mjs';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { tempDir } from './temp-dirs';

const FIXTURES = resolve('tests/fixtures/cargo-lockfiles');
const read = (...path: string[]) =>
  readFileSync(join(FIXTURES, ...path), 'utf8');
const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const SUM = 'a'.repeat(64);
const entry = (extra: string) =>
  `version = 4\n\n[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "${CRATES}"\n${extra}`;

describe('Cargo.lock: [replace]', () => {
  it('does not send a crates.io entry that [replace] replaces (a real lock) and counts it as replaced', () => {
    const parsed = parseCargoLock(read('replace', 'Cargo.lock'));
    expect(parsed.components).toEqual([]);
    expect(parsed.skipped.replaced).toBe(1);
    // the replacement is its own entry, with no source: counted under its own source
    expect(parsed.skipped.local).toBe(2);
    expect(JSON.stringify(parsed)).not.toContain('internal-only');
  });

  it('counts a replaced entry without a checksum, whatever form replace has (this form was not seen in a real lock)', () => {
    const parsed = parseCargoLock(
      entry(
        'replace = "foo 0.1.0 (git+https://example.invalid/r#0123456789abcdef)"\n'
      )
    );
    expect(parsed.components).toEqual([]);
    expect(parsed.skipped.replaced).toBe(1);
  });

  it('refuses a replace that is not a string', () => {
    expect(() => parseCargoLock(entry('replace = 1\n'))).toThrow(LockfileError);
    expect(() =>
      parseCargoLock(entry(`checksum = "${SUM}"\nreplace = ["a"]\n`))
    ).toThrow(/a package replace is not a string/);
  });

  it('is an error, not a clean check, when every entry is replaced', () => {
    const dir = tempDir('ceviora-replace-');
    writeFileSync(join(dir, 'Cargo.lock'), read('replace', 'Cargo.lock'));
    expect(() =>
      buildRequest(
        parseArgs(['--ref', 'main'], {}),
        dir,
        { CARGO_HOME: tempDir('ceviora-home-') },
        () => {}
      )
    ).toThrow(/no package of the lockfile can be checked/);
  });

  it('counts replaced as 0 for a lock that replaces nothing', () => {
    const parsed = parseCargoLock(read('v4', 'Cargo.lock'));
    expect(parsed.skipped).toMatchObject({ replaced: 0, local: 2, git: 1 });
  });
});

describe('Cargo.lock: [[patch.unused]]', () => {
  it('sends nothing from a patch entry that no package uses', () => {
    const base = read('v4', 'Cargo.lock');
    const patched = `${base}\n[[patch.unused]]\nname = "unused-internal"\nversion = "9.9.9"\nsource = "${CRATES}"\nchecksum = "${SUM}"\n`;
    const plain = parseCargoLock(base);
    const withPatch = parseCargoLock(patched);
    expect(withPatch.components).toEqual(plain.components);
    expect(withPatch.skipped).toEqual(plain.skipped);
    expect(JSON.stringify(withPatch)).not.toContain('unused-internal');
  });
});

describe('the stored crate name', () => {
  it.each([
    'serde_json',
    'Serde-JSON',
    'TOKIO',
    'a_B-c_D',
    'x',
    'syn',
    'Foo_Bar_BAZ',
    '\u212Aey',
  ])('is the same in the CLI and on the server for %j', name => {
    expect(storedCrateName(name)).toBe(
      ECOSYSTEMS['crates.io'].storedName(name)
    );
  });
});

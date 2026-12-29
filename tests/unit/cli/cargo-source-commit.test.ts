// @vitest-environment node
// The source of a git package in Cargo.lock ends with `#` and the commit, and a dependency names the package without
// them. They are cut off in time that grows with the length of the text, whatever it contains.
import { describe, expect, it } from 'vitest';
import { before, parseCargoLock } from '../../../cli/lib/lockfile.mjs';

const CHECKSUM = 'a'.repeat(64);
const GIT = 'git+https://git.example/x?branch=main';
const lock = (source: string, dependency: string) => `version = 4

[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "both 1.0.0 (${dependency})",
 "leaf",
]

[[package]]
name = "both"
version = "1.0.0"
source = "${source}"
dependencies = [
 "leaf",
]

[[package]]
name = "both"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "${CHECKSUM}"

[[package]]
name = "leaf"
version = "2.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "${CHECKSUM}"
`;

describe('the commit of a git source in Cargo.lock', () => {
  it('is left out where a dependency names the package', () => {
    const { components } = parseCargoLock(lock(`${GIT}#0123abc`, GIT));
    const leaf = components.find((c: { name: string }) => c.name === 'leaf');
    // the git package is the one the app needs: the crate of the same name on crates.io is not a direct dependency
    const both = components.find((c: { name: string }) => c.name === 'both');
    // (one dependency that names no entry would leave every package without the mark)
    expect(leaf?.direct).toBe(true);
    expect(both?.direct).toBe(false);
  });

  it('takes no quadratic time with many marks before a line break', () => {
    const start = process.threadCpuUsage();
    try {
      parseCargoLock(lock(`git+${'#'.repeat(200_000)}\\n`, GIT));
    } catch {
      // (whether such a lockfile is refused is not the point here)
    }
    const used = process.threadCpuUsage(start);
    expect((used.user + used.system) / 1000).toBeLessThan(5_000);
  });

  it.each([
    ['a#b#c', 'a'],
    ['#b', ''],
    ['a', 'a'],
    ['', ''],
    ['a#b\nc', 'a'],
  ])('%j before the mark is %j', (text, expected) => {
    expect(before(text, '#')).toBe(expected);
  });
});

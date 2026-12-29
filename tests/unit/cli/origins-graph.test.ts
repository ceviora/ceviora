// A dependency that names no entry of the lockfile is a lockfile that does not say where its packages come from, not an
// error of the working out (ADR-0033 section 2): no `originsFailed`, so no line in the CI log.
import { describe, expect, it } from 'vitest';
import { parseCargoLock, parseUvLock } from '@/cli/lib/lockfile.mjs';
import { graphOf, withOrigins } from '@/cli/lib/origins.mjs';
import { parseYarnLockForCheck } from '@/cli/lib/yarn-lockfile.mjs';
import {
  dep,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';

const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const crate = (name: string, dependencies: string[], source = true) =>
  [
    '[[package]]',
    `name = "${name}"`,
    'version = "1.0.0"',
    ...(source
      ? [`source = "${CRATES}"`, `checksum = "${'a'.repeat(64)}"`]
      : []),
    `dependencies = [${dependencies.map(d => `"${d}"`).join(', ')}]`,
    '',
  ].join('\n');
const berry = (dependency: string) =>
  [
    '__metadata:',
    '  version: 10',
    '',
    '"a@npm:^1.0.0":',
    '  version: 1.0.0',
    '  resolution: "a@npm:1.0.0"',
    '  dependencies:',
    `    ${dependency}: "npm:^1.0.0"`,
    '  linkType: hard',
    '',
    '"app@workspace:.":',
    '  version: 0.0.0-use.local',
    '  resolution: "app@workspace:."',
    '  dependencies:',
    '    a: "npm:^1.0.0"',
    '  linkType: soft',
    '',
    '"z@npm:^1.0.0":',
    '  version: 1.0.0',
    '  resolution: "z@npm:1.0.0"',
    '  linkType: hard',
    '',
  ].join('\n');

describe('a dependency that names no entry', () => {
  it.each([
    [
      'Cargo.lock',
      (d: string) =>
        parseCargoLock(
          `version = 4\n\n${[
            crate('app', ['a'], false),
            crate('a', [d]),
            crate('z', []),
          ].join('\n')}`
        ),
    ],
    ['yarn.lock', (d: string) => parseYarnLockForCheck(berry(d))],
  ])('%s: nothing is said, and it is not an error', (_, read) => {
    expect(read('z')).toHaveProperty('paths', { via: [[1, 0]], more: [] });
    const gone = read('gone');
    expect(gone).not.toHaveProperty('paths');
    expect(gone).not.toHaveProperty('originsFailed');
    expect(gone.components).toEqual(read('z').components);
  });

  it('uv.lock refuses such a lockfile as a whole', () => {
    expect(() =>
      parseUvLock(
        uvLock([
          reg('a', '1.0', [dep('gone')]),
          root({ dependencies: [dep('a')] }),
        ])
      )
    ).toThrow();
  });

  it('the shared graph says so whether it is named as nothing or as something unknown', () => {
    const entries = ['a', 'b'];
    const say = (named: (e: string) => unknown) =>
      graphOf(entries, () => ({ component: undefined, direct: false }), named);
    expect(say(() => null)).toBeNull();
    expect(say(e => (e === 'a' ? [undefined] : []))).toBeNull();
    expect(say(e => (e === 'a' ? ['c'] : []))).toBeNull();
    expect(say(e => (e === 'a' ? ['b'] : []))).toHaveLength(2);
    const result = { components: [], skipped: {} };
    expect(withOrigins(result as never, () => say(() => ['c']))).toEqual(
      result
    );
  });
});

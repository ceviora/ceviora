// Where a package comes from (ADR-0033 section 2) for pnpm-lock.yaml and package-lock.json: the graph is read apart
// from the packages, so a graph that cannot be read never changes which packages are checked.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePackageLock, parsePnpmLock } from '@/cli/lib/lockfile.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

interface Read {
  components: { name: string; version: string; direct: boolean }[];
  paths?: { via: number[][]; more: number[] };
}
/** `{'name@version': 'a b +'}`: the origins by name, and `+` when there are more. */
const origins = (r: Read) =>
  r.paths &&
  Object.fromEntries(
    r.paths.via.map(([at, ...from]) => {
      const c = r.components[at!]!;
      return [
        `${c.name}@${c.version}`,
        [
          ...from.map(o => r.components[o]!.name),
          ...(r.paths!.more.includes(at!) ? ['+'] : []),
        ].join(' '),
      ];
    })
  );

const INTEGRITY = 'resolution: {integrity: sha512-x}';
const v9 = (
  importers: string,
  packages: Record<string, string>,
  snapshots: string
) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    importers,
    '',
    'packages:',
    '',
    ...Object.entries(packages).flatMap(([key, resolution]) => [
      `  ${key}:`,
      `    ${resolution}`,
      '',
    ]),
    'snapshots:',
    '',
    snapshots,
    '',
  ].join('\n');
const importer = (deps: Record<string, string>) =>
  [
    '  .:',
    '    dependencies:',
    ...Object.entries(deps).flatMap(([name, version]) => [
      `      ${name}:`,
      `        specifier: '*'`,
      `        version: ${version}`,
    ]),
  ].join('\n');

describe('pnpm-lock.yaml', () => {
  const PACKAGES = {
    'a@1.0.0': INTEGRITY,
    "'@s/b@2.0.0'": INTEGRITY,
    'peer@1.0.0': INTEGRITY,
    'peer@2.0.0': INTEGRITY,
    'real@3.0.0': INTEGRITY,
    'opt@1.0.0': INTEGRITY,
  };
  const SNAPSHOTS = [
    '  a@1.0.0(peer@1.0.0):',
    '    dependencies:',
    "      '@s/b': 2.0.0(peer@1.0.0)",
    '      peer: 1.0.0',
    '    transitivePeerDependencies:',
    '      - supports-color',
    '',
    "  '@s/b@2.0.0(peer@1.0.0)':",
    '    dependencies:',
    '      alias: real@3.0.0',
    '      peer: 1.0.0',
    '    optionalDependencies:',
    '      opt: 1.0.0',
    '',
    '  opt@1.0.0:',
    '    optional: true',
    '',
    '  peer@1.0.0: {}',
    '',
    '  peer@2.0.0: {}',
    '',
    '  real@3.0.0:',
    '    dependencies:',
    '      peer: 2.0.0',
  ].join('\n');

  it('v9: through peers, aliases and optional dependencies, by version', () => {
    expect(
      origins(
        parsePnpmLock(
          v9(importer({ a: '1.0.0(peer@1.0.0)' }), PACKAGES, SNAPSHOTS)
        )
      )
    ).toEqual({
      '@s/b@2.0.0': 'a',
      'opt@1.0.0': 'a',
      'peer@1.0.0': 'a',
      'peer@2.0.0': 'a',
      'real@3.0.0': 'a',
    });
  });

  it('v9: copies of a version that differ in their peers lead to what each of them asks for', () => {
    const packages = Object.fromEntries(
      ['a@1.0.0', 'b@1.0.0', 'c@1.0.0', 'm@1.0.0', 'p@1.0.0', 'p@2.0.0'].map(
        key => [key, INTEGRITY]
      )
    );
    const lock = v9(
      importer({ a: '1.0.0', b: '1.0.0' }),
      packages,
      [
        '  a@1.0.0:',
        '    dependencies:',
        '      m: 1.0.0(p@1.0.0)',
        '',
        '  b@1.0.0:',
        '    dependencies:',
        '      m: 1.0.0(p@2.0.0)',
        '',
        '  c@1.0.0: {}',
        '',
        '  m@1.0.0(p@1.0.0):',
        '    dependencies:',
        '      c: 1.0.0',
        '      p: 1.0.0',
        '',
        '  m@1.0.0(p@2.0.0):',
        '    dependencies:',
        '      p: 2.0.0',
        '',
        '  p@1.0.0: {}',
        '',
        '  p@2.0.0: {}',
      ].join('\n')
    );
    // both lead to m@1.0.0, but `b` to the copy that has no `c`: updating `b` would not remove it
    expect(origins(parsePnpmLock(lock))).toEqual({
      'c@1.0.0': 'a',
      'm@1.0.0': 'a b',
      'p@1.0.0': 'a',
      'p@2.0.0': 'b',
    });
  });

  it('v6: the dependencies are with the packages', () => {
    const lock = [
      "lockfileVersion: '6.0'",
      '',
      'dependencies:',
      '  a:',
      '    specifier: ^1.0.0',
      '    version: 1.0.0(peer@1.0.0)',
      '',
      'packages:',
      '',
      '  /a@1.0.0(peer@1.0.0):',
      `    ${INTEGRITY}`,
      '    peerDependencies:',
      "      peer: '*'",
      '    dependencies:',
      '      alias: /real@3.0.0',
      '      peer: 1.0.0',
      '    dev: false',
      '',
      '  /peer@1.0.0:',
      `    ${INTEGRITY}`,
      '    dev: false',
      '',
      '  /real@3.0.0:',
      `    ${INTEGRITY}`,
      '    dev: false',
      '',
    ].join('\n');
    expect(origins(parsePnpmLock(lock))).toEqual({
      'peer@1.0.0': 'a',
      'real@3.0.0': 'a',
    });
  });

  it('a package that is not sent is followed and never named; a workspace package is not an origin', () => {
    const r = parsePnpmLock(
      v9(
        importer({
          a: '1.0.0',
          'secret-pkg': 'https://codeload.github.com/o/secret-pkg/tar.gz/0123',
          own: 'link:../own',
        }),
        {
          'a@1.0.0': INTEGRITY,
          'both@1.0.0': INTEGRITY,
          'secret-pkg@https://codeload.github.com/o/secret-pkg/tar.gz/0123':
            'resolution: {tarball: https://codeload.github.com/o/secret-pkg/tar.gz/0123}',
        },
        [
          '  a@1.0.0:',
          '    dependencies:',
          '      both: 1.0.0',
          '      own2: link:../own2',
          '',
          '  both@1.0.0: {}',
          '',
          '  secret-pkg@https://codeload.github.com/o/secret-pkg/tar.gz/0123:',
          '    dependencies:',
          '      both: 1.0.0',
        ].join('\n')
      )
    );
    expect(origins(r)).toEqual({ 'both@1.0.0': 'a +' });
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it.each([
    [
      'a dependency without an entry',
      SNAPSHOTS.replace('opt: 1.0.0', 'opt: 9.9.9'),
    ],
    [
      'a line pnpm does not write',
      SNAPSHOTS.replace('      peer: 2.0.0', '      peer: {version: 2.0.0}'),
    ],
  ])('%s: nothing is said, and the packages are the same', (_, snapshots) => {
    expect(snapshots).not.toBe(SNAPSHOTS);
    const lock = (s: string) =>
      parsePnpmLock(v9(importer({ a: '1.0.0(peer@1.0.0)' }), PACKAGES, s));
    const r: Read = lock(snapshots);
    expect(r.paths).toBeUndefined();
    expect(r).not.toHaveProperty('originsFailed');
    expect(r.components).toEqual(lock(SNAPSHOTS).components);
  });

  it.each([
    [
      'a directory',
      'file:local',
      'resolution: {directory: local, type: directory}',
    ],
    [
      'a tarball',
      'file:x.tgz',
      'resolution: {integrity: sha512-x, tarball: file:x.tgz}',
    ],
    [
      'a tarball with an @ in its name',
      'file:x@1.tgz',
      'resolution: {integrity: sha512-x, tarball: file:x@1.tgz}',
    ],
  ])(
    '%s of the project itself is followed, never named',
    (_, spec, resolution) => {
      const r = parsePnpmLock(
        v9(
          importer({ a: '1.0.0', 'secret-pkg': `${spec}(a@1.0.0)` }),
          {
            'a@1.0.0': INTEGRITY,
            'both@1.0.0': INTEGRITY,
            'only@1.0.0': INTEGRITY,
            [`secret-pkg@${spec}`]: resolution,
          },
          [
            '  a@1.0.0:',
            '    dependencies:',
            '      both: 1.0.0',
            '',
            '  both@1.0.0: {}',
            '',
            '  only@1.0.0: {}',
            '',
            `  secret-pkg@${spec}(a@1.0.0):`,
            '    dependencies:',
            '      both: 1.0.0',
            '      only: 1.0.0',
          ].join('\n')
        )
      );
      // (`only` comes in through the package that is not sent alone: no row)
      expect(origins(r)).toEqual({ 'both@1.0.0': 'a +' });
      expect(JSON.stringify(r)).not.toContain('secret');
    }
  );

  it('a local package without an entry is no reason to stop', () => {
    const r: Read = parsePnpmLock(
      v9(
        importer({ a: '1.0.0', own: 'file:../own' }),
        { 'a@1.0.0': INTEGRITY },
        '  a@1.0.0: {}'
      )
    );
    expect(r.components.map(c => c.name)).toEqual(['a']);
  });

  it('a package of a URL with an @ in it is not taken for an alias', () => {
    const url = 'https://pkg.example/vite@abc1234';
    const r = parsePnpmLock(
      v9(
        importer({ a: '1.0.0', vite: url }),
        {
          'a@1.0.0': INTEGRITY,
          'b@1.0.0': INTEGRITY,
          [`vite@${url}`]: `resolution: {tarball: ${url}}`,
        },
        [
          '  a@1.0.0:',
          '    dependencies:',
          '      b: 1.0.0',
          '',
          '  b@1.0.0: {}',
          '',
          `  vite@${url}:`,
          '    dependencies:',
          '      b: 1.0.0',
        ].join('\n')
      )
    );
    expect(origins(r)).toEqual({ 'b@1.0.0': 'a +' });
  });

  it('a key that is too long for one line: nothing is said', () => {
    const read = (...long: string[]): Read =>
      parsePnpmLock(
        v9(
          importer({ a: '1.0.0' }),
          { 'a@1.0.0': INTEGRITY, 'b@1.0.0': INTEGRITY },
          [
            '  a@1.0.0:',
            '    dependencies:',
            '      b: 1.0.0',
            '',
            '  b@1.0.0: {}',
            '',
            ...long,
          ].join('\n')
        )
      );
    expect(origins(read())).toEqual({ 'b@1.0.0': 'a' });
    const long = `b@1.0.0(${'x'.repeat(1100)}@1.0.0)`;
    for (const lines of [
      [`  ? ${long}`, '  : dependencies:', '      a: 1.0.0'],
      ['  : dependencies:', '      a: 1.0.0'],
    ])
      expect(read(...lines)).toEqual({ ...read(), paths: undefined });
  });

  it('as many entries as fit in a lockfile that GitHub App reads do not fill its memory', () => {
    const entries = Array.from(
      { length: 600_000 },
      (_, i) => `  p${i}@1.0.0: {}`
    );
    const started = process.threadCpuUsage();
    const r: Read = parsePnpmLock(
      v9(
        importer({ a: '1.0.0' }),
        { 'a@1.0.0': INTEGRITY, 'b@1.0.0': INTEGRITY },
        entries.join('\n')
      )
    );
    expect(r.components).toHaveLength(2);
    expect(r.paths).toBeUndefined();
    expect(cpuMsSince(started)).toBeLessThan(5000);
  });

  it('this repository’s own lockfile: every transitive package has an origin', () => {
    const r: Read = parsePnpmLock(
      readFileSync(join(process.cwd(), 'pnpm-lock.yaml'), 'utf8')
    );
    const transitive = r.components.filter(c => !c.direct).length;
    expect(transitive).toBeGreaterThan(100);
    expect(r.paths!.via).toHaveLength(transitive);
  });
});

const npm = (
  name: string,
  version = '1.0.0',
  extra: Record<string, unknown> = {}
) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
  ...extra,
});
const lock = (packages: Record<string, unknown>) =>
  parsePackageLock(JSON.stringify({ lockfileVersion: 3, packages })) as Read;

describe('package-lock.json', () => {
  it('follows the copy that Node would load, from each place a package is installed in', () => {
    expect(
      origins(
        lock({
          '': { dependencies: { a: '1', b: '1' } },
          'node_modules/a': npm('a', '1.0.0', { dependencies: { x: '1' } }),
          'node_modules/b': npm('b', '1.0.0', { dependencies: { x: '2' } }),
          'node_modules/b/node_modules/x': npm('x', '2.0.0', {
            dependencies: { y: '1', z: '1' },
          }),
          'node_modules/b/node_modules/y': npm('y', '2.0.0'),
          'node_modules/x': npm('x', '1.0.0', { dependencies: { y: '1' } }),
          'node_modules/y': npm('y', '1.0.0'),
          'node_modules/z': npm('z', '1.0.0'),
        })
      )
    ).toEqual({
      'x@1.0.0': 'a',
      'x@2.0.0': 'b',
      'y@1.0.0': 'a',
      'y@2.0.0': 'b',
      'z@1.0.0': 'b',
    });
  });

  it('joins what two copies of one version come from', () => {
    const c = npm('c', '1.0.0');
    expect(
      origins(
        lock({
          '': { dependencies: { a: '1', b: '1' } },
          'node_modules/a': npm('a', '1.0.0', { dependencies: { c: '1' } }),
          'node_modules/a/node_modules/c': c,
          'node_modules/b': npm('b', '1.0.0', { dependencies: { c: '1' } }),
          'node_modules/b/node_modules/c': c,
        })
      )
    ).toEqual({ 'c@1.0.0': 'a b' });
  });

  it('through peers and optional dependencies that are there; ones that are not are no reason to stop', () => {
    expect(
      origins(
        lock({
          '': { dependencies: { a: '1' } },
          'node_modules/a': npm('a', '1.0.0', {
            peerDependencies: { p: '1', gone: '1' },
            optionalDependencies: { o: '1', 'only-darwin': '1' },
          }),
          'node_modules/o': npm('o'),
          'node_modules/p': npm('p'),
        })
      )
    ).toEqual({ 'o@1.0.0': 'a', 'p@1.0.0': 'a' });
  });

  it('an optional peer is not what a package is there for, unless it is asked for as well', () => {
    const optionalPeer = {
      peerDependencies: { terser: '*' },
      peerDependenciesMeta: { terser: { optional: true } },
    };
    const read = (extra: Record<string, unknown>) =>
      origins(
        lock({
          '': { dependencies: { vite: '1', webpack: '1' } },
          'node_modules/vite': npm('vite', '1.0.0', {
            ...optionalPeer,
            ...extra,
          }),
          'node_modules/webpack': npm('webpack', '1.0.0', {
            dependencies: { terser: '1' },
          }),
          'node_modules/terser': npm('terser'),
        })
      );
    expect(read({})).toEqual({ 'terser@1.0.0': 'webpack' });
    expect(read({ optionalDependencies: { terser: '1' } })).toEqual({
      'terser@1.0.0': 'vite webpack',
    });
    expect(
      read({ peerDependenciesMeta: { terser: { optional: false } } })
    ).toEqual({
      'terser@1.0.0': 'vite webpack',
    });
    expect(read({ peerDependenciesMeta: null })).toEqual({
      'terser@1.0.0': 'vite webpack',
    });
  });

  it('an optional peer that npm keeps for the package that names it comes from that package', () => {
    // `npm i -D vite lightningcss`, then `npm rm lightningcss`: the entry stays, marked `peer` and `optional`
    const kept = { peer: true, optional: true, dev: true };
    const read = (marks: Record<string, unknown>) =>
      origins(
        lock({
          '': { devDependencies: { vite: '6' } },
          'node_modules/vite': npm('vite', '6.0.0', {
            peerDependencies: { lightningcss: '*' },
            peerDependenciesMeta: { lightningcss: { optional: true } },
          }),
          'node_modules/lightningcss': npm('lightningcss', '1.0.0', {
            ...marks,
            dependencies: { 'detect-libc': '2' },
          }),
          'node_modules/detect-libc': npm('detect-libc', '2.0.0', marks),
        })
      );
    expect(read(kept)).toEqual({
      'detect-libc@2.0.0': 'vite',
      'lightningcss@1.0.0': 'vite',
    });
    expect(read({ optional: true })).toEqual({});
    expect(read({ peer: true })).toEqual({});
  });

  it('an optional peer that something else asks for is not there for the package that names it', () => {
    // npm marks the optional dependencies of a peer `peer` and `optional` as well
    const marks = { peer: true, optional: true };
    expect(
      origins(
        lock({
          '': { dependencies: { a: '1', b: '1' } },
          'node_modules/a': npm('a', '1.0.0', { peerDependencies: { v: '1' } }),
          'node_modules/b': npm('b', '1.0.0', {
            peerDependencies: { x: '*' },
            peerDependenciesMeta: { x: { optional: true } },
          }),
          'node_modules/v': npm('v', '1.0.0', {
            peer: true,
            optionalDependencies: { x: '1' },
          }),
          'node_modules/x': npm('x', '1.0.0', marks),
        })
      )
    ).toEqual({ 'v@1.0.0': 'a', 'x@1.0.0': 'a' });
  });

  it('an optional peer that only what it brought asks for still comes from the package that names it', () => {
    // `npm i -D css-loader webpack`, then `npm rm webpack`
    const kept = { peer: true, optional: true, dev: true };
    expect(
      origins(
        lock({
          '': { devDependencies: { 'css-loader': '7' } },
          'node_modules/css-loader': npm('css-loader', '7.0.0', {
            peerDependencies: { webpack: '5' },
            peerDependenciesMeta: { webpack: { optional: true } },
          }),
          'node_modules/webpack': npm('webpack', '5.0.0', {
            ...kept,
            dependencies: { 'terser-webpack-plugin': '5', tapable: '2' },
          }),
          'node_modules/terser-webpack-plugin': npm(
            'terser-webpack-plugin',
            '5.0.0',
            { ...kept, peerDependencies: { webpack: '5' } }
          ),
          'node_modules/tapable': npm('tapable', '2.0.0', kept),
        })
      )
    ).toEqual({
      'tapable@2.0.0': 'css-loader',
      'terser-webpack-plugin@5.0.0': 'css-loader',
      'webpack@5.0.0': 'css-loader',
    });
  });

  it('what comes inside the tarball of a package may have no entry', () => {
    const read = (bundleDependencies: unknown) =>
      origins(
        lock({
          '': { dependencies: { oxide: '4' } },
          'node_modules/oxide': npm('oxide', '4.0.0', {
            dependencies: { '@emnapi/core': '1', there: '1' },
            bundleDependencies,
          }),
          'node_modules/there': npm('there'),
        })
      );
    expect(read(['@emnapi/core'])).toEqual({ 'there@1.0.0': 'oxide' });
    expect(read(['there'])).toBeUndefined();
    expect(read(undefined)).toBeUndefined();
    expect(read({ '@emnapi/core': 1 })).toBeUndefined();
  });

  it('a small lockfile with a path nested very deep takes no time, and its packages are checked', () => {
    const names = Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [`n${i}`, '1'])
    );
    const deep = `node_modules/a/${'d/'.repeat(3000)}node_modules/b`;
    const started = process.threadCpuUsage();
    const r = lock({
      '': { dependencies: { a: '1' } },
      'node_modules/a': npm('a', '1.0.0', { dependencies: { c: '1' } }),
      'node_modules/c': npm('c'),
      [deep]: npm('b', '1.0.0', { peerDependencies: names }),
    });
    expect(r.components.map(c => c.name)).toEqual(['a', 'b', 'c']);
    expect(r).not.toHaveProperty('originsFailed');
    expect(r.paths).toBeUndefined();
    // the same in a package of the workspace, where it says which packages are direct
    expect(() =>
      lock({
        '': {},
        ['w/'.repeat(3000) + 'w']: { dependencies: names },
        'node_modules/a': npm('a'),
      })
    ).toThrow('a workspace package is nested too deep');
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });

  it('a workspace package is not an origin, and what it asks for is', () => {
    expect(
      origins(
        lock({
          '': { workspaces: ['packages/*'] },
          'node_modules/app': { resolved: 'packages/app', link: true },
          'packages/app': { dependencies: { a: '1' } },
          'node_modules/a': npm('a', '1.0.0', { dependencies: { c: '1' } }),
          'node_modules/c': npm('c'),
        })
      )
    ).toEqual({ 'c@1.0.0': 'a' });
  });

  it('a private package is followed and never named', () => {
    const r = lock({
      '': { dependencies: { a: '1', 'secret-pkg': '1' } },
      'node_modules/a': npm('a', '1.0.0', { dependencies: { c: '1' } }),
      'node_modules/secret-pkg': {
        version: '1.0.0',
        resolved: 'https://npm.corp.example/secret-pkg/-/secret-pkg-1.0.0.tgz',
        dependencies: { c: '1' },
      },
      'node_modules/c': npm('c'),
    });
    expect(origins(r)).toEqual({ 'c@1.0.0': 'a +' });
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('a dependency without an entry: nothing is said, and the packages are the same', () => {
    const packages = (dependencies: Record<string, string>) => ({
      '': { dependencies: { a: '1' } },
      'node_modules/a': npm('a', '1.0.0', { dependencies }),
      'node_modules/c': npm('c'),
    });
    const broken = lock(packages({ c: '1', gone: '1' }));
    expect(broken.paths).toBeUndefined();
    expect(broken).not.toHaveProperty('originsFailed');
    expect(broken.components).toEqual(lock(packages({ c: '1' })).components);
  });
});

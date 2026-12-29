// A package-lock.json or pnpm-lock.yaml whose tarball is of another version than the entry says: what is installed would
// not be what is checked (yarn.lock: yarn-lock.test.ts).
import { describe, expect, it } from 'vitest';
import {
  LockfileError,
  parsePackageLock,
  parsePnpmLock,
} from '@/cli/lib/lockfile.mjs';

const NPM = 'https://registry.npmjs.org';
const npm = (name: string, version: string, url: string) =>
  parsePackageLock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { [name]: '*' } },
        [`node_modules/${name}`]: { version, resolved: url },
      },
    })
  );
const pnpm = (name: string, version: string, url: string) =>
  parsePnpmLock(
    [
      "lockfileVersion: '9.0'",
      '',
      'packages:',
      '',
      `  '${name}@${version}':`,
      `    resolution: {integrity: sha512-x, tarball: ${url}}`,
      '',
    ].join('\n')
  );

describe.each([
  ['package-lock.json', npm],
  ['pnpm-lock.yaml', pnpm],
])('%s', (_, read) => {
  const versions = (name: string, version: string, file: string) =>
    read(name, version, `${NPM}/${name}/-/${file}`).components.map(
      (c: { name: string; version: string }) => `${c.name}@${c.version}`
    );

  it.each([
    ['a', '1.0.0', 'a-1.0.0.tgz'],
    ['@s/a', '1.0.0-rc.1', 'a-1.0.0-rc.1.tgz'],
    // published long ago
    ['express', '3.0.0-rc3', 'express-3.0.0rc3.tgz'],
    ['thirty-two', '0.0.1', 'thirty-two@0.0.1.tgz'],
    [
      'esprima-fb',
      '3001.1.0-dev-harmony-fb',
      'esprima-fb-3001.0001.0000-dev-harmony-fb.tgz',
    ],
    // says nothing of the version
    ['a', '1.0.0', 'package.tgz'],
    ['a', '1.0.0', 'a-latest.tgz'],
  ])('%s@%s from %s is sent', (name, version, file) => {
    expect(versions(name, version, file)).toEqual([`${name}@${version}`]);
  });

  it.each([
    ['a', '1.0.0', 'a-6.6.6.tgz'],
    ['@s/a', '1.0.0', 'a-6.6.6.tgz'],
    ['a', '1.0.0', 'a@6.6.6.tgz'],
    ['a', '4.17.2-1', 'a-4.17.21.tgz'],
    ['a', '1.0.0', 'a-10.0.0.tgz'],
    ['a', '1.1.0', 'a-1.10.0.tgz'],
    ['a', '1.0.0', 'a-01.0.1.tgz'],
    ['a', '1.0.0', 'a-1.0.0-evil.tgz'],
    ['a', '1.0.0', 'a-%36.6.6.tgz'],
  ])('%s@%s from %s is an error', (name, version, file) => {
    expect(() => versions(name, version, file)).toThrow(LockfileError);
    expect(() => versions(name, version, file)).toThrow(
      `an entry of ${name} resolves to the tarball of another version than it says`
    );
  });
});

describe('a file name that hides the version from one decoding', () => {
  // registry.npmjs.org and registry.yarnpkg.com decode it twice, and serve 1.3.0
  const HIDDEN = [
    'evil-%2531.3.0.tgz',
    '%2565vil-1.3.0.tgz',
    'evil-%zz1.3.0.tgz',
  ];
  const byUrl = (_: string, version: string, url: string) =>
    parsePnpmLock(
      [
        "lockfileVersion: '9.0'",
        '',
        'packages:',
        '',
        `  'evil@${url}':`,
        `    resolution: {integrity: sha512-x, tarball: ${url}}`,
        `    version: ${version}`,
        '',
      ].join('\n')
    );
  it.each(
    [npm, pnpm, byUrl].flatMap(read => HIDDEN.map(file => ({ read, file })))
  )('$read.name: $file is an error', ({ read, file }) => {
    expect(() => read('evil', '9.9.9', `${NPM}/evil/-/${file}`)).toThrow(
      new LockfileError(
        'an entry of evil resolves to a tarball whose name cannot be read'
      )
    );
  });
});

// What pnpm writes for `"left-pad": "https://…/left-pad-1.3.0.tgz"` when the default registry is another one
describe('pnpm-lock.yaml: a package that is asked for by the URL of its tarball', () => {
  const read = (
    name: string,
    url: string,
    own: string | null,
    options: { anyRegistry?: boolean } = {}
  ) =>
    parsePnpmLock(
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    dependencies:',
        `      '${name}':`,
        `        specifier: ${url}`,
        `        version: ${url}`,
        '',
        'packages:',
        '',
        '  other@1.0.0:',
        '    resolution: {integrity: sha512-x}',
        '',
        `  '${name}@${url}':`,
        `    resolution: {tarball: ${url}}`,
        ...(own ? [`    version: ${own}`] : []),
        '',
        'snapshots:',
        '',
        '  other@1.0.0: {}',
        '',
        `  '${name}@${url}':`,
        '    dependencies:',
        '      other: 1.0.0',
        '',
      ].join('\n'),
      options
    );
  const PUBLIC = `${NPM}/left-pad/-/left-pad-1.3.0.tgz`;

  it.each([
    ['left-pad', PUBLIC, {}],
    ['@s/left-pad', `${NPM}/@s/left-pad/-/left-pad-1.3.0.tgz`, {}],
    [
      'left-pad',
      'https://npm.corp.example/left-pad/-/left-pad-1.3.0.tgz',
      { anyRegistry: true },
    ],
  ])(
    '%s from %s is checked by the version of the entry',
    (name, url, options) => {
      const r = read(name, url, '1.3.0', options);
      expect(
        r.components.map(
          (c: { name: string; version: string; direct: boolean }) => [
            c.name,
            c.version,
            c.direct,
          ]
        )
      ).toEqual(
        [
          [name, '1.3.0', true],
          ['other', '1.0.0', false],
        ].sort()
      );
      const at = r.components.findIndex(
        (c: { name: string }) => c.name === name
      );
      expect(r).toHaveProperty('paths', { via: [[1 - at, at]], more: [] });
    }
  );

  it('an entry of another version than its tarball is an error; one with no version is counted', () => {
    expect(() => read('left-pad', PUBLIC, '9.9.9')).toThrow(LockfileError);
    const r = read('left-pad', PUBLIC, null);
    expect(r.components.map((c: { name: string }) => c.name)).toEqual([
      'other',
    ]);
    expect(r.skipped.invalid).toBe(1);
  });

  it.each([
    ['dependencies', 'devDependencies'],
    ['devDependencies', 'dependencies'],
  ])(
    'asked for by its version in %s and by the URL in %s is not only for development',
    (first, second) => {
      const r = parsePnpmLock(
        [
          "lockfileVersion: '9.0'",
          '',
          'importers:',
          '',
          '  a:',
          `    ${first}:`,
          '      left-pad:',
          '        specifier: 1.3.0',
          '        version: 1.3.0',
          '',
          '  b:',
          `    ${second}:`,
          '      left-pad:',
          `        specifier: ${PUBLIC}`,
          `        version: ${PUBLIC}`,
          '',
          'packages:',
          '',
          '  left-pad@1.3.0:',
          '    resolution: {integrity: sha512-x}',
          '',
          `  left-pad@${PUBLIC}:`,
          `    resolution: {tarball: ${PUBLIC}}`,
          '    version: 1.3.0',
          '',
        ].join('\n')
      );
      expect(r.components).toEqual([
        {
          ecosystem: 'npm',
          name: 'left-pad',
          version: '1.3.0',
          direct: true,
          dev: false,
        },
      ]);
    }
  );

  it('is only for development when every one that asks for it is', () => {
    const r = parsePnpmLock(
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    devDependencies:',
        '      left-pad:',
        '        specifier: 1.3.0',
        '        version: 1.3.0',
        '',
        'packages:',
        '',
        '  left-pad@1.3.0:',
        '    resolution: {integrity: sha512-x}',
        '',
      ].join('\n')
    );
    expect(r.components[0]).toMatchObject({ direct: true, dev: true });
  });
});

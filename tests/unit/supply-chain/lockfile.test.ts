import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  LockfileError,
  parsePackageLock,
  parsePnpmLock,
  privateScopesFromNpmrc,
} from '../../../cli/lib/lockfile.mjs';

const pnpmLock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    dependencies:
      '@headlessui/react':
        specifier: ^2.2.10
        version: 2.2.10(react-dom@19.3.1(react@19.3.1))(react@19.3.1)
      react:
        specifier: ^19.3.1
        version: 19.3.1
      string-width-cjs:
        specifier: npm:string-width@^4.2.0
        version: string-width@4.2.3
      local-lib:
        specifier: link:../local-lib
        version: link:../local-lib
      '@corp/internal':
        specifier: ^1.0.0
        version: 1.0.0
    devDependencies:
      vitest:
        specifier: ^5.0.0
        version: 5.0.0

packages:

  '@headlessui/react@2.2.10':
    resolution: {integrity: sha512-aaa}

  react@19.3.1:
    resolution: {integrity: sha512-bbb}

  string-width@4.2.3:
    resolution: {integrity: sha512-ccc}

  vitest@5.0.0:
    resolution: {integrity: sha512-ddd}

  '@corp/internal@1.0.0':
    resolution: {integrity: sha512-eee}

  from-git@1.0.0:
    resolution: {tarball: https://codeload.github.com/x/from-git/tar.gz/abc}

  from-repo@2.0.0:
    resolution: {type: git, repo: https://github.com/x/from-repo.git, commit: abc}

  loose-ansi@1.0.0:
    resolution: {integrity: sha512-fff}

snapshots:

  '@headlessui/react@2.2.10(react-dom@19.3.1(react@19.3.1))(react@19.3.1)':
    dependencies:
      react: 19.3.1
`;

describe('parsePnpmLock', () => {
  it('reads every registry package with its real name, and marks direct and dev dependencies', () => {
    const { components, skipped } = parsePnpmLock(pnpmLock);

    expect(components).toEqual([
      {
        ecosystem: 'npm',
        name: '@corp/internal',
        version: '1.0.0',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: '@headlessui/react',
        version: '2.2.10',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'loose-ansi',
        version: '1.0.0',
        direct: false,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'react',
        version: '19.3.1',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'string-width',
        version: '4.2.3',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'vitest',
        version: '5.0.0',
        direct: true,
        dev: true,
      },
    ]);
    expect(skipped).toMatchObject({ tarball: 1, git: 1 });
  });

  it('reports an aliased dependency under the package it really installs (an alias cannot hide a malicious release)', () => {
    const names = parsePnpmLock(pnpmLock).components.map(
      c => `${c.name}@${c.version}`
    );

    expect(names).toContain('string-width@4.2.3');
    expect(names).not.toContain('string-width-cjs@4.2.3');
  });

  it('never sends packages of an excluded (private) scope', () => {
    const { components, skipped } = parsePnpmLock(pnpmLock, {
      excludeScopes: ['@Corp'],
    });

    expect(components.map(c => c.name)).not.toContain('@corp/internal');
    expect(skipped.excludedScope).toBe(1);
  });

  it('reads the lockfile of this repository', () => {
    const { components } = parsePnpmLock(
      readFileSync('pnpm-lock.yaml', 'utf8')
    );

    expect(components.length).toBeGreaterThan(500);
    expect(components.find(c => c.name === 'semver' && c.direct)).toBeDefined();
    expect(components.every(c => !c.version.includes('('))).toBe(true);
  });

  it('reads the v6 key format', () => {
    const v6 =
      "lockfileVersion: '6.0'\n\npackages:\n\n  /lodash@4.17.21:\n    resolution: {integrity: sha512-x}\n\n  /@babel/core@7.24.0(supports-color@8.1.1):\n    resolution: {integrity: sha512-y}\n";

    expect(
      parsePnpmLock(v6).components.map(c => `${c.name}@${c.version}`)
    ).toEqual(['@babel/core@7.24.0', 'lodash@4.17.21']);
  });
});

const packageLock = JSON.stringify({
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': {
      name: 'app',
      dependencies: { express: '^4.19.2', lodashish: 'npm:lodash@^4.17.21' },
      devDependencies: { jest: '^29.0.0' },
    },
    'node_modules/express': {
      version: '4.19.2',
      resolved: 'https://registry.npmjs.org/express/-/express-4.19.2.tgz',
    },
    'node_modules/lodashish': {
      name: 'lodash',
      version: '4.17.21',
      resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz',
    },
    'node_modules/jest': {
      version: '29.0.0',
      resolved: 'https://registry.npmjs.org/jest/-/jest-29.0.0.tgz',
      dev: true,
    },
    'node_modules/express/node_modules/debug': {
      version: '2.6.9',
      resolved: 'https://registry.npmjs.org/debug/-/debug-2.6.9.tgz',
    },
    'node_modules/@corp/secret': {
      version: '1.0.0',
      resolved: 'https://npm.corp.example/@corp/secret/-/secret-1.0.0.tgz',
    },
    'node_modules/from-git': {
      version: '1.0.0',
      resolved: 'git+ssh://git@github.com/x/from-git.git#abc',
    },
    'node_modules/workspace-pkg': {
      resolved: 'packages/workspace-pkg',
      link: true,
    },
  },
});

describe('parsePackageLock', () => {
  it('reads public registry packages, real names of aliases, nesting and dev flags', () => {
    const { components, skipped } = parsePackageLock(packageLock);

    expect(components).toEqual([
      {
        ecosystem: 'npm',
        name: 'debug',
        version: '2.6.9',
        direct: false,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'express',
        version: '4.19.2',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'npm',
        name: 'jest',
        version: '29.0.0',
        direct: true,
        dev: true,
      },
      {
        ecosystem: 'npm',
        name: 'lodash',
        version: '4.17.21',
        direct: true,
        dev: false,
      },
    ]);
    expect(skipped).toMatchObject({ privateRegistry: 1, git: 1, local: 1 });
  });

  it('rejects lockfileVersion 1', () => {
    expect(() =>
      parsePackageLock(JSON.stringify({ lockfileVersion: 1, dependencies: {} }))
    ).toThrow(/lockfileVersion 1/);
  });
});

describe('privateScopesFromNpmrc', () => {
  it('returns scopes mapped to a non-public registry and ignores every other line', () => {
    const npmrc = [
      '@corp:registry=https://npm.corp.example/',
      '//npm.corp.example/:_authToken=${NPM_TOKEN}',
      '@public:registry=https://registry.npmjs.org',
      'always-auth=true',
    ].join('\n');

    expect([...privateScopesFromNpmrc(npmrc)]).toEqual(['@corp']);
  });
});

describe('lockfile reading fails closed (audit cases)', () => {
  const v9 = (packages: string) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n${packages}`;

  it.each([
    [
      'pnpm 7 (lockfile 5.4)',
      'lockfileVersion: 5.4\n\npackages:\n\n  /evil/1.0.0:\n    resolution: {integrity: sha512-x}\n',
    ],
    [
      'no lockfileVersion',
      'packages:\n\n  evil@1.0.0:\n    resolution: {integrity: sha512-x}\n',
    ],
    [
      'packages indented with 4 spaces',
      "lockfileVersion: '9.0'\n\npackages:\n\n    evil@1.0.0:\n      resolution: {integrity: sha512-x}\n",
    ],
    [
      'an entry with no resolution it understands',
      v9('  evil@1.0.0:\n    engines: {node: x}\n'),
    ],
  ])('rejects %s instead of returning fewer packages', (_label, content) => {
    expect(() => parsePnpmLock(content)).toThrow(LockfileError);
  });

  it('rejects an entry written as a one-line flow mapping next to normal ones', () => {
    const content = v9(
      "  a@1.0.0:\n    resolution: {integrity: sha512-x}\n\n  'evil@1.0.0': {resolution: {integrity: sha512-y}}\n"
    );

    expect(() => parsePnpmLock(content)).toThrow(LockfileError);
  });

  it('rejects a packages section written in flow style', () => {
    expect(() =>
      parsePnpmLock(
        "lockfileVersion: '9.0'\n\npackages: {'evil@1.0.0': {resolution: {integrity: sha512-y}}}\n"
      )
    ).toThrow(LockfileError);
  });

  it('rejects a direct dependency that has no package entry', () => {
    const content =
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      evil:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-x}\n";

    expect(() => parsePnpmLock(content)).toThrow(
      /no package entry \(evil@1.0.0\)/
    );
  });

  it('treats a registry URL with the default port as the same registry', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/evil': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org:443/evil/-/evil-1.0.0.tgz',
        },
      },
    });

    expect(parsePackageLock(lock).components.map(c => c.name)).toEqual([
      'evil',
    ]);
  });

  it('checks registry packages that carry their tarball URL (lockfile-include-tarball-url)', () => {
    const { components } = parsePnpmLock(
      v9(
        "  '@ctrl/tinycolor@4.1.1':\n    resolution: {integrity: sha512-x, tarball: https://registry.npmjs.org/@ctrl/tinycolor/-/tinycolor-4.1.1.tgz}\n"
      )
    );

    expect(components.map(c => `${c.name}@${c.version}`)).toEqual([
      '@ctrl/tinycolor@4.1.1',
    ]);
  });

  it('rejects an entry whose registry tarball is another package (a lockfile hiding what it installs)', () => {
    expect(() =>
      parsePnpmLock(
        v9(
          '  left-pad@1.3.0:\n    resolution: {integrity: sha512-x, tarball: https://registry.npmjs.org/evil/-/evil-1.0.0.tgz}\n'
        )
      )
    ).toThrow(/resolves to a tarball of evil/);
  });

  it('never sends a git dependency written in block style, nor the credential in its URL', () => {
    const { components, skipped } = parsePnpmLock(
      v9(
        '  priv@git+https://ghp_SECRET@github.com/corp/priv.git#abc:\n    resolution:\n      type: git\n      repo: https://ghp_SECRET@github.com/corp/priv.git\n      commit: abc\n\n  ok@1.0.0:\n    resolution: {integrity: sha512-y}\n'
      )
    );

    expect(JSON.stringify(components)).not.toContain('ghp_SECRET');
    expect(components.map(c => c.name)).toEqual(['ok']);
    expect(skipped.git).toBe(1);
  });

  it('takes the package-lock name from the registry URL, not from a "name" field that says otherwise', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { evil: '1.0.0' } },
        'node_modules/evil': {
          name: 'harmless',
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/evil/-/evil-1.0.0.tgz',
        },
      },
    });

    expect(parsePackageLock(lock).components.map(c => c.name)).toEqual([
      'evil',
    ]);
  });

  it('checks packages from the yarn mirror and from a declared registry mirror, and counts others as private', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/a': {
          version: '1.0.0',
          resolved: 'https://registry.yarnpkg.com/a/-/a-1.0.0.tgz',
        },
        'node_modules/b': {
          version: '1.0.0',
          resolved:
            'https://artifactory.corp/api/npm/npm-remote/b/-/b-1.0.0.tgz',
        },
      },
    });

    expect(parsePackageLock(lock).components.map(c => c.name)).toEqual(['a']);
    expect(parsePackageLock(lock).skipped.privateRegistry).toBe(1);
    expect(
      parsePackageLock(lock, {
        registryMirrors: ['https://artifactory.corp/api/npm/npm-remote'],
      }).components.map(c => c.name)
    ).toEqual(['a', 'b']);
  });

  it('does not quote the input when package-lock.json is not JSON', () => {
    expect(() => parsePackageLock('SECRET=abc not json')).toThrow(
      'package-lock.json is not valid JSON'
    );
    try {
      parsePackageLock('SECRET=abc not json');
    } catch (error) {
      expect((error as Error).message).not.toContain('SECRET');
    }
  });
});

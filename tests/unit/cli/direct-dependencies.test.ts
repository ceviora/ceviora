// Which packages of a lockfile are direct (ADR-0033 section 1): Cargo.lock from the packages with no source,
// package-lock.json from the workspace members too, and "unknown" (never "transitive") when the lockfile does not say.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '@/cli/ceviora-check.mjs';
import { findingsFromVerdict } from '@/cli/lib/findings.mjs';
import { parseCargoLock, parsePackageLock } from '@/cli/lib/lockfile.mjs';
import { tempDir } from './temp-dirs';

const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const crate = (
  name: string,
  version: string,
  dependencies: string[] = [],
  source: string | null = CRATES
) =>
  [
    '[[package]]',
    `name = "${name}"`,
    `version = "${version}"`,
    ...(source === null ? [] : [`source = "${source}"`]),
    ...(source === CRATES ? [`checksum = "${'a'.repeat(64)}"`] : []),
    ...(dependencies.length > 0
      ? ['dependencies = [', ...dependencies.map(d => ` "${d}",`), ']']
      : []),
    '',
  ].join('\n');
const directCrates = (...packages: string[]) =>
  parseCargoLock(`version = 4\n\n${packages.join('\n')}`)
    .components.filter((c: { direct: boolean }) => c.direct)
    .map((c: { name: string; version: string }) => `${c.name}@${c.version}`);

describe('direct dependencies of a Cargo.lock', () => {
  it('are what the packages with no source depend on, and no further', () => {
    expect(
      directCrates(
        crate('app', '0.1.0', ['core', 'sha2'], null),
        crate('core', '0.1.0', ['cfg-if'], null),
        crate('cfg-if', '1.0.5'),
        crate('digest', '0.11.3'),
        crate('sha2', '0.11.3', ['cfg-if', 'digest'])
      )
    ).toEqual(['cfg-if@1.0.5', 'sha2@0.11.3']);
  });

  it('are told apart by version when a name is there twice', () => {
    expect(
      directCrates(
        crate('app', '0.1.0', ['syn 2.0.48'], null),
        crate('syn', '1.0.109'),
        crate('syn', '2.0.48')
      )
    ).toEqual(['syn@2.0.48']);
  });

  it('are told apart by source when the version is the same too', () => {
    const git = 'git+https://example.test/syn?branch=main#0123456789abcdef';
    const both = [crate('syn', '2.0.48'), crate('syn', '2.0.48', [], git)];
    expect(
      directCrates(
        crate('app', '0.1.0', [`syn 2.0.48 (${CRATES})`], null),
        ...both
      )
    ).toEqual(['syn@2.0.48']);
    // the dependency on the git one has no commit in its source
    expect(
      directCrates(
        crate(
          'app',
          '0.1.0',
          ['other', 'syn 2.0.48 (git+https://example.test/syn?branch=main)'],
          null
        ),
        crate('other', '1.0.0'),
        ...both
      )
    ).toEqual(['other@1.0.0']);
  });

  it('name the package of the project when a published one has the same name and version', () => {
    const lib = (source: string | null) => crate('lib', '1.0.0', [], source);
    // Cargo writes the source of the published one
    expect(
      directCrates(
        crate('app', '0.1.0', ['a', 'lib 1.0.0'], null),
        crate('a', '1.0.0', [`lib 1.0.0 (${CRATES})`]),
        lib(null),
        lib(CRATES)
      )
    ).toEqual(['a@1.0.0']);
    expect(
      directCrates(
        crate('app', '0.1.0', ['a', 'lib 1.0.0'], null),
        crate('a', '1.0.0'),
        lib(null),
        lib(null)
      )
    ).toEqual([]);
  });

  it.each([
    ['names two packages', 'syn'],
    ['names none', 'missing'],
  ])('are none at all when one of them %s', (_, dependency) => {
    expect(
      directCrates(
        crate('app', '0.1.0', ['other', dependency], null),
        crate('other', '1.0.0'),
        crate('syn', '1.0.109'),
        crate('syn', '2.0.48')
      )
    ).toEqual([]);
  });

  it('are none when no package is without a source', () => {
    expect(
      directCrates(crate('a', '1.0.0', ['b']), crate('b', '1.0.0'))
    ).toEqual([]);
  });
});

const npm = (name: string, version = '1.0.0') => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
});
const directNpm = (packages: Record<string, unknown>) =>
  parsePackageLock(JSON.stringify({ lockfileVersion: 3, packages }))
    .components.filter((c: { direct: boolean }) => c.direct)
    .map((c: { name: string; version: string }) => `${c.name}@${c.version}`);

describe('direct dependencies of a package-lock.json with workspaces', () => {
  const root = { workspaces: ['packages/*'], dependencies: { a: '^1.0.0' } };

  it('are those of the members too: dependencies, optional, dev and peers', () => {
    expect(
      directNpm({
        '': root,
        'node_modules/app': { resolved: 'packages/app', link: true },
        'packages/app': {
          dependencies: { b: '1' },
          optionalDependencies: { c: '1' },
          devDependencies: { '@s/d': '1' },
          peerDependencies: { e: '1' },
        },
        ...Object.fromEntries(
          ['a', 'b', 'c', '@s/d', 'e'].map(n => [`node_modules/${n}`, npm(n)])
        ),
      })
    ).toEqual(['@s/d@1.0.0', 'a@1.0.0', 'b@1.0.0', 'c@1.0.0', 'e@1.0.0']);
  });

  it('are the copy the member gets: its own before a parent directory’s, and that before the root’s', () => {
    const packages = {
      '': {},
      'packages/app': { dependencies: { a: '1', b: '1', c: '1' } },
      'packages/app/node_modules/a': npm('a', '3.0.0'),
      'packages/node_modules/a': npm('a', '2.0.0'),
      'packages/node_modules/b': npm('b', '2.0.0'),
      'node_modules/a': npm('a', '1.0.0'),
      'node_modules/b': npm('b', '1.0.0'),
      'node_modules/c': npm('c', '1.0.0'),
      'node_modules/c/node_modules/a': npm('a', '4.0.0'),
    };
    expect(directNpm(packages)).toEqual(['a@3.0.0', 'b@2.0.0', 'c@1.0.0']);
  });

  it('are the peers of the project itself, and one that is not installed is no reason to stop', () => {
    expect(
      directNpm({
        '': {
          peerDependencies: { react: '*', 'not-there': '*' },
          devDependencies: { react: '1' },
        },
        'node_modules/react': npm('react'),
        'node_modules/x': npm('x', '1.0.0'),
      })
    ).toEqual(['react@1.0.0']);
    expect(
      directNpm({
        '': { peerDependencies: { react: '*' } },
        'node_modules/react': { ...npm('react'), peer: true },
      })
    ).toEqual(['react@1.0.0']);
  });

  it('are not what an installed package asks for', () => {
    expect(
      directNpm({
        '': root,
        'node_modules/a': { ...npm('a'), dependencies: { b: '1' } },
        'node_modules/b': npm('b'),
      })
    ).toEqual(['a@1.0.0']);
  });
});

describe('the finding of a package in an Issue', () => {
  const body = (direct: boolean, directKnown?: boolean) =>
    findingsFromVerdict({
      ...(directKnown === undefined ? {} : { directKnown }),
      findings: [
        {
          advisoryId: 'GHSA-aaaa-bbbb-cccc',
          isMalicious: false,
          summary: null,
          aliases: [],
          ecosystem: 'npm',
          name: 'a',
          version: '1.0.0',
          direct,
          dev: false,
          reason: 'semver-range',
        },
      ],
    })[0]!.body;

  it.each([
    [true, true, 'Dependency: direct'],
    [false, true, 'Dependency: transitive'],
    [false, undefined, 'Dependency: transitive'],
    [
      false,
      false,
      'Dependency: unknown (this lockfile does not say which dependencies are direct)',
    ],
  ])('direct %s, known %s: %s', (direct, known, line) => {
    expect(body(direct, known).split('\n')).toContain(line);
  });
});

describe('a run of ceviora-check on a Cargo.lock', () => {
  const run = async (lock: string) => {
    const dir = tempDir('ceviora-direct-');
    writeFileSync(join(dir, 'Cargo.lock'), lock);
    const out = join(dir, 'findings.json');
    const answer = {
      status: 'vulnerable',
      contractVersion: 1,
      fail: true,
      malicious: 0,
      vulnerable: 1,
      unknown: 0,
      // a server that says otherwise is not believed
      directKnown: true,
      findings: [
        {
          advisoryId: 'RUSTSEC-2026-0001',
          isMalicious: false,
          summary: null,
          aliases: [],
          ecosystem: 'crates.io',
          name: 'digest',
          version: '0.11.3',
          direct: false,
          dev: false,
          reason: 'semver-range',
        },
      ],
      dataSyncedAt: null,
    };
    await main(
      [
        '--ref',
        'main',
        '--lockfile',
        join(dir, 'Cargo.lock'),
        '--findings-out',
        out,
      ],
      {
        CEVIORA_URL: 'https://ceviora.example',
        CEVIORA_TOKEN: 't',
        CARGO_HOME: dir,
      },
      async () => new Response(JSON.stringify(answer), { status: 200 })
    );
    return JSON.parse(readFileSync(out, 'utf8'))[0].body as string;
  };
  const rest = [crate('digest', '0.11.3'), crate('sha2', '0.11.3', ['digest'])];

  it('writes transitive when the lockfile says which are direct, unknown when it does not', async () => {
    expect(
      await run(
        `version = 4\n\n${[crate('app', '0.1.0', ['sha2'], null), ...rest].join('\n')}`
      )
    ).toMatch(/^Dependency: transitive$/m);
    expect(await run(`version = 4\n\n${rest.join('\n')}`)).toMatch(
      /^Dependency: unknown \(/m
    );
  });
});

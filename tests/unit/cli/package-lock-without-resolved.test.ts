// @vitest-environment node
// An entry of a package-lock.json without `resolved` (npm's omit-lockfile-registry-resolved, and a package inside the
// tarball of another) comes from the default registry: when that one is private, its name is not sent.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import { parsePackageLock } from '../../../cli/lib/lockfile.mjs';

// (os.homedir() does not follow a stubbed HOME in a worker thread, and the real one must not be read)
const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async original => {
  const os = { ...(await original<object>()), homedir: () => home.dir };
  return { ...os, default: os };
});

const PRIVATE = 'https://npm.corp.example/';
const tarball = (name: string, version = '1.0.0') =>
  `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
const lock = (packages: Record<string, object>) =>
  JSON.stringify({
    name: 'app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'app', dependencies: { 'corp-tool': '1', known: '1' } },
      ...packages,
    },
  });
const MIXED = lock({
  'node_modules/corp-tool': { version: '1.0.0' },
  'node_modules/known': {
    version: '1.0.0',
    resolved: tarball('known'),
    dependencies: { below: '1' },
  },
  'node_modules/below': { version: '1.0.0', resolved: tarball('below') },
  'node_modules/known/node_modules/inside': {
    version: '1.0.0',
    inBundle: true,
  },
  'node_modules/from-git': {
    version: '1.0.0',
    resolved: 'git+ssh://git@git.example/x.git#abc',
  },
  'node_modules/linked': { resolved: 'packages/linked', link: true },
});

let dir: string;
let repo: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ceviora-resolved-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
  mkdirSync(join(dir, 'home'));
  home.dir = join(dir, 'home');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const request = (
  content: string,
  env: Record<string, string> = {},
  ...args: string[]
) => {
  writeFileSync(join(repo, 'package-lock.json'), content);
  return buildRequest(
    parseArgs(['--ref', 'main', ...args]),
    repo,
    env,
    () => {}
  );
};
const names = (sent: { components: { name: string }[] }) =>
  sent.components.map(c => c.name).sort();
const EVERY = ['below', 'corp-tool', 'inside', 'known'];

describe('entries without `resolved`', () => {
  it.each([
    [
      '.npmrc',
      () => {
        writeFileSync(join(repo, '.npmrc'), `registry=${PRIVATE}`);
        return {};
      },
    ],
    ['a variable', () => ({ npm_config_registry: PRIVATE })],
    [
      'the file of NPM_CONFIG_USERCONFIG',
      () => {
        writeFileSync(join(dir, 'ci.npmrc'), `registry=${PRIVATE}`);
        return { NPM_CONFIG_USERCONFIG: join(dir, 'ci.npmrc') };
      },
    ],
  ])('are counted, not sent, with a private default in %s', (_, setting) => {
    const sent = request(MIXED, setting() as Record<string, string>);
    expect(names(sent)).toEqual(['below', 'known']);
    expect(sent.skipped).toMatchObject({
      privateRegistry: 2,
      git: 1,
      local: 1,
    });
    expect(JSON.stringify(sent)).not.toMatch(/corp|inside/);
  });

  it('are sent when the default is public, not set, or declared as a mirror', () => {
    expect(names(request(MIXED))).toEqual(EVERY);
    expect(
      names(
        request(MIXED, { npm_config_registry: 'https://registry.npmjs.org' })
      )
    ).toEqual(EVERY);
    const mirrored = request(
      MIXED,
      { npm_config_registry: PRIVATE },
      '--registry-mirror',
      PRIVATE
    );
    expect(names(mirrored)).toEqual(EVERY);
    expect(mirrored.skipped.privateRegistry).toBe(0);
  });

  it.each(['https://registry.npmjs.org:443/', 'https://REGISTRY.npmjs.org/'])(
    'are checked with the public registry written as %s: another spelling must not take them out of the check',
    url => {
      expect(names(request(MIXED, { npm_config_registry: url }))).toEqual(
        EVERY
      );
    }
  );

  it('a lockfile of nothing else is not a clean check, and the message says what to do', () => {
    const only = lock({ 'node_modules/corp-tool': { version: '1.0.0' } });
    const env = { npm_config_registry: PRIVATE };
    expect(() => request(only, env)).toThrow(
      /no package of the lockfile can be checked .*--registry-mirror/
    );
    expect(() => request(only, env)).not.toThrow(/corp-tool/);
    expect(names(request(only, env, '--registry-mirror', PRIVATE))).toEqual([
      'corp-tool',
    ]);
  });

  it('what comes in only through one of them has the mark of something that is not sent, as from any private package', () => {
    const through = (corp: object) =>
      request(
        lock({
          'node_modules/corp-tool': {
            version: '1.0.0',
            dependencies: { below: '1' },
            ...corp,
          },
          'node_modules/known': {
            version: '1.0.0',
            resolved: tarball('known'),
          },
          'node_modules/below': {
            version: '1.0.0',
            resolved: tarball('below'),
          },
        }),
        { npm_config_registry: PRIVATE }
      );
    const recorded = through({
      resolved: `${PRIVATE}corp-tool/-/corp-tool-1.0.0.tgz`,
    });
    expect(through({}).paths).toEqual(recorded.paths);
    expect(names(through({}))).toEqual(['below', 'known']);
  });

  it('are read as before without the option (the GitHub App does not read .npmrc)', () => {
    expect(names(parsePackageLock(MIXED))).toEqual(EVERY);
  });
});

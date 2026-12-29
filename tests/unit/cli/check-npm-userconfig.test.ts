// @vitest-environment node
// The .npmrc that NPM_CONFIG_USERCONFIG names is read like the others: `actions/setup-node` writes the registry of a
// private scope there, and a pnpm-lock.yaml does not say where a package came from.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';

// (os.homedir() does not follow a stubbed HOME in a worker thread, and the real one must not be read)
const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async original => {
  const os = { ...(await original<object>()), homedir: () => home.dir };
  return { ...os, default: os };
});

const PRIVATE = 'https://npm.corp.example/';
/** What actions/setup-node writes for `registry-url` and `scope`. */
const setupNode = (scope: string, url: string) =>
  `//${new URL(url).host}/:_authToken=\${NODE_AUTH_TOKEN}\n${scope}registry=${url}`;
const PNPM = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@corp/internal':
        specifier: 1.0.0
        version: 1.0.0
      left-pad:
        specifier: 1.3.0
        version: 1.3.0

packages:

  '@corp/internal@1.0.0':
    resolution: {integrity: sha512-aaaa}

  left-pad@1.3.0:
    resolution: {integrity: sha512-bbbb}

snapshots:

  '@corp/internal@1.0.0': {}

  left-pad@1.3.0: {}
`;

let dir: string;
let repo: string;
let config: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ceviora-userconfig-'));
  repo = join(dir, 'repo');
  config = join(dir, 'runner.npmrc');
  mkdirSync(repo);
  mkdirSync(join(dir, 'home'));
  home.dir = join(dir, 'home');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), PNPM);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const request = (env: Record<string, string>, ...args: string[]) =>
  buildRequest(parseArgs(['--ref', 'main', ...args]), repo, env, () => {});
const names = (env: Record<string, string>, ...args: string[]) =>
  request(env, ...args)
    .components.map((c: { name: string }) => c.name)
    .sort();
const ALL = ['@corp/internal', 'left-pad'];

describe('the .npmrc of npm_config_userconfig', () => {
  it.each([
    'NPM_CONFIG_USERCONFIG',
    'npm_config_userconfig',
    'Npm_Config_UserConfig',
  ])('%s: the packages of a private scope are not sent', key => {
    writeFileSync(config, setupNode('@corp:', PRIVATE));
    const sent = request({ [key]: config });
    expect(sent.components.map((c: { name: string }) => c.name)).toEqual([
      'left-pad',
    ]);
    expect(sent.skipped.excludedScope).toBe(1);
    expect(JSON.stringify(sent)).not.toMatch(/corp|NODE_AUTH_TOKEN/);
  });

  it('a private default registry stops the check, unless it is declared as a mirror', () => {
    writeFileSync(config, setupNode('', PRIVATE));
    const env = { NPM_CONFIG_USERCONFIG: config };
    expect(() => names(env)).toThrow(/default registry is not the public/);
    expect(names(env, '--registry-mirror', PRIVATE)).toEqual(ALL);
  });

  it('the public registry (the usual one, to publish) changes nothing', () => {
    writeFileSync(config, setupNode('', 'https://registry.npmjs.org/'));
    expect(names({ NPM_CONFIG_USERCONFIG: config })).toEqual(ALL);
  });

  it.each(['https://registry.npmjs.org:443/', 'https://REGISTRY.npmjs.org'])(
    'the public registry written as %s is still the public one',
    url => {
      writeFileSync(config, `registry=${url}\n@corp:registry=${url}`);
      expect(names({ NPM_CONFIG_USERCONFIG: config })).toEqual(ALL);
    }
  );

  it('the .npmrc of the repository and a variable win over it', () => {
    writeFileSync(config, `@corp:registry=${PRIVATE}`);
    const env = { NPM_CONFIG_USERCONFIG: config };
    expect(
      names({
        ...env,
        'npm_config_@corp:registry': 'https://registry.npmjs.org/',
      })
    ).toEqual(ALL);
    writeFileSync(
      join(repo, '.npmrc'),
      '@corp:registry=https://registry.npmjs.org/'
    );
    expect(names(env)).toEqual(ALL);
  });

  it('a private scope of the .npmrc in $HOME is kept beside it', () => {
    writeFileSync(join(dir, 'home', '.npmrc'), `@corp:registry=${PRIVATE}`);
    writeFileSync(config, '@other:registry=https://other.example/');
    expect(names({ NPM_CONFIG_USERCONFIG: config })).toEqual(['left-pad']);
  });

  it('wins over the .npmrc in $HOME for the same scope', () => {
    writeFileSync(
      join(dir, 'home', '.npmrc'),
      '@corp:registry=https://registry.npmjs.org/'
    );
    writeFileSync(config, `@corp:registry=${PRIVATE}`);
    expect(names({ NPM_CONFIG_USERCONFIG: config })).toEqual(['left-pad']);
  });

  it('a path with a variable left in it stops the check (npm puts it in); spaces around a path do not matter', () => {
    writeFileSync(config, `@corp:registry=${PRIVATE}`);
    expect(() =>
      names({ NPM_CONFIG_USERCONFIG: '${X}/ci.npmrc', X: dir })
    ).toThrow(/NPM_CONFIG_USERCONFIG has a variable in it/);
    expect(names({ NPM_CONFIG_USERCONFIG: ` ${config} ` })).toEqual([
      'left-pad',
    ]);
  });

  it('a relative path is one of the working directory, and `~` is $HOME', () => {
    writeFileSync(join(repo, 'ci.npmrc'), `@corp:registry=${PRIVATE}`);
    expect(names({ NPM_CONFIG_USERCONFIG: 'ci.npmrc' })).toEqual(['left-pad']);
    writeFileSync(join(dir, 'home', 'my.npmrc'), `@corp:registry=${PRIVATE}`);
    expect(names({ NPM_CONFIG_USERCONFIG: '~/my.npmrc' })).toEqual([
      'left-pad',
    ]);
  });

  it.each([
    ['one that is not there', () => join(dir, 'none')],
    ['one below a file', () => join(repo, 'pnpm-lock.yaml', 'x')],
    ['the null device', () => devNull],
    ['an empty value', () => ''],
  ])('%s says nothing', (_, path) => {
    expect(names({ NPM_CONFIG_USERCONFIG: path() })).toEqual(ALL);
  });

  it('one that cannot be read stops the check, and is named on one line', () => {
    const odd = join(dir, 'a\n::error::b\u001b[31m');
    mkdirSync(odd);
    const message = (path: string) => {
      try {
        names({ NPM_CONFIG_USERCONFIG: path });
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };
    expect(message(odd)).toMatch(/^cannot read .* which registry npm uses$/);
    expect(message(odd)).not.toMatch(/[\n\u001b]/);
    writeFileSync(config, '#'.repeat(1024 * 1024 + 1));
    expect(message(config)).toContain('cannot read');
  });

  it('the command itself: nothing of the scope in what would be sent', () => {
    writeFileSync(config, setupNode('@corp:', PRIVATE));
    const run = spawnSync(
      process.execPath,
      [
        join(process.cwd(), 'cli/bin/ceviora-check.mjs'),
        '--ref',
        'main',
        '--dry-run',
      ],
      {
        cwd: repo,
        env: { HOME: join(dir, 'home'), NPM_CONFIG_USERCONFIG: config },
        encoding: 'utf8',
      }
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('left-pad');
    expect(run.stdout + run.stderr).not.toContain('@corp');
  });
});

// ceviora-check on a yarn.lock (ADR-0033 section 3): the request, which registry settings it reads, and that the names
// of private packages stay on this machine.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '@/cli/ceviora-check.mjs';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import { parseLockfile } from '@/app/lib/github-app/lockfile';
import { tempDir } from './temp-dirs';

const fixture = (name: string) =>
  readFileSync(
    join(process.cwd(), 'tests/fixtures/yarn-lockfiles', `${name}.lock`),
    'utf8'
  );
const BERRY = fixture('yarn-4.19.0');
const PRIVATE = `${BERRY}
"@corp/secret@npm:^1.0.0":
  version: 1.0.0
  resolution: "@corp/secret@npm:1.0.0"
  languageName: node
  linkType: hard
`;

// (a worker thread's process.env does not reach os.homedir())
let home = '';
vi.mock('node:os', async original => {
  const os = await original<typeof import('node:os')>();
  return { ...os, homedir: () => home || os.homedir() };
});
beforeEach(() => {
  home = tempDir('ceviora-yarn-home-');
});

/** A project in `<root>/repo/app`, with files given by their path from `<root>`. */
function project(files: Record<string, string>) {
  const root = tempDir('ceviora-yarn-');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return join(root, 'repo/app');
}
const LOCK = 'repo/app/yarn.lock';
const build = (
  dir: string,
  args: string[] = [],
  env: Record<string, string> = {},
  warn: (line: string) => void = () => {}
) => buildRequest(parseArgs(['--ref', 'main', ...args], {}), dir, env, warn);
const server = (url: string) => `npmRegistryServer: "${url}"\n`;
const CORP = 'https://npm.corp.example/';
const SCOPE = `npmScopes:\n  corp:\n    npmRegistryServer: "${CORP}"\n    npmAuthToken: hunter2\n`;

describe('ceviora check: yarn.lock', () => {
  it.each(['yarn-1.22.22', 'yarn-3.8.7', 'yarn-4.19.0'])(
    '%s: a request the server accepts, the same as the GitHub App builds',
    name => {
      const body = build(project({ [LOCK]: fixture(name) }));
      expect(CheckRequestSchema.safeParse(body).success).toBe(true);
      expect(body.lockfileKind).toBe('yarn-lock');
      expect(parseLockfile('yarn-lock', fixture(name))).toMatchObject({
        ok: true,
        components: body.components,
        skipped: body.skipped,
      });
    }
  );

  it('is taken last, and the others are named when it is there too', () => {
    const warn = vi.fn();
    const pnpm = `lockfileVersion: '9.0'\n\npackages:\n\n  keyv@5.5.1:\n    resolution: {integrity: sha512-x}\n`;
    const dir = project({ [LOCK]: BERRY, 'repo/app/pnpm-lock.yaml': pnpm });
    expect(build(dir, [], {}, warn).lockfileKind).toBe('pnpm-lock');
    expect(warn.mock.calls.flat().join()).toMatch(/not checked: yarn\.lock/);
  });

  describe('a private default registry stops a berry lockfile', () => {
    it.each([
      ['next to the lockfile', { 'repo/app/.yarnrc.yml': server(CORP) }, {}],
      ['in a parent directory', { '.yarnrc.yml': server(CORP) }, {}],
      ['in the environment', {}, { YARN_NPM_REGISTRY_SERVER: CORP }],
      [
        'in a file of another name',
        { 'repo/.corprc': server(CORP) },
        { YARN_RC_FILENAME: '.corprc' },
      ],
      // yarn does not look at the case of these names
      [
        'in the environment, lower case',
        {},
        { yarn_npm_registry_server: CORP },
      ],
      // what yarn 3.8.7 and 4.19.0 take for the same setting
      ...[
        'YARN_NPM__REGISTRY_SERVER',
        'yarn_npm-registry-server',
        'yarn_npm.registry.server',
        'yarn__npm registry_server_',
        // (yarn trims the name first)
        'YARN_NPM_REGISTRY_SERVER\t',
      ].map(
        name =>
          [`in the environment as "${name}"`, {}, { [name]: CORP }] as const
      ),
      [
        'in two spellings of the variable',
        {},
        {
          YARN_NPM_REGISTRY_SERVER: 'https://registry.npmjs.org',
          Yarn_Npm_Registry_Server: CORP,
        },
      ],
      [
        'in a file of another name, lower case',
        { 'repo/.corprc': server(CORP) },
        { yarn_rc_filename: '.corprc' },
      ],
    ])('%s', (_, files, env) => {
      expect(() =>
        build(project({ [LOCK]: BERRY, ...files }), [], env)
      ).toThrow(/the default registry is not the public npm registry/);
    });

    it('in the home directory', () => {
      writeFileSync(join(home, '.yarnrc.yml'), server(CORP));
      expect(() => build(project({ [LOCK]: BERRY }))).toThrow(
        /the default registry is not the public npm registry/
      );
    });

    it('in the .yarnrc.yml of the home directory, whatever YARN_RC_FILENAME says', () => {
      // (yarn 4 reads this one, yarn 3 the one of the other name)
      for (const name of ['.yarnrc.yml', '.corprc']) {
        home = tempDir('ceviora-yarn-home-');
        writeFileSync(join(home, name), server(CORP));
        expect(() =>
          build(project({ [LOCK]: BERRY }), [], { YARN_RC_FILENAME: '.corprc' })
        ).toThrow(/the default registry is not the public npm registry/);
      }
    });

    it('in the home directory when that is on the way to the project', () => {
      const dir = project({
        [LOCK]: BERRY,
        '.yarnrc.yml': server('https://registry.npmjs.org'),
        'repo/.yarnrc.yml': server(CORP),
      });
      home = dirname(dir);
      expect(() => build(dir)).toThrow(/is not the public npm registry/);
    });

    it('above where a symbolic link leads', () => {
      const real = project({ [LOCK]: BERRY, 'repo/.yarnrc.yml': server(CORP) });
      const folder = join(tempDir('ceviora-yarn-link-'), 'app');
      symlinkSync(real, folder);
      expect(() => build(folder)).toThrow(/is not the public npm registry/);
      const elsewhere = tempDir('ceviora-yarn-link-');
      symlinkSync(join(real, 'yarn.lock'), join(elsewhere, 'yarn.lock'));
      expect(() => build(elsewhere)).toThrow(/is not the public npm registry/);
    });

    it('above where the working directory or the folder of the lockfile really is', () => {
      const corp = project({
        'repo/.yarnrc.yml': server(CORP),
        'repo/app/x': '',
      });
      const plain = project({ [LOCK]: BERRY });
      const link = join(tempDir('ceviora-yarn-link-'), 'app');
      symlinkSync(corp, link);
      // the working directory is a link, and the lockfile is somewhere else
      expect(() =>
        build(link, ['--lockfile', join(plain, 'yarn.lock')])
      ).toThrow(/is not the public npm registry/);
      // the lockfile is a link: next to the link, and in a folder that is a link itself
      symlinkSync(join(plain, 'yarn.lock'), join(corp, 'yarn.lock'));
      for (const folder of [corp, link])
        expect(() =>
          build(plain, ['--lockfile', join(folder, 'yarn.lock')])
        ).toThrow(/is not the public npm registry/);
      const aside = tempDir('ceviora-yarn-link-');
      writeFileSync(join(aside, '.yarnrc.yml'), server(CORP));
      symlinkSync(plain, join(aside, 'app'));
      expect(() =>
        build(plain, ['--lockfile', join(aside, 'app/yarn.lock')])
      ).toThrow(/is not the public npm registry/);
      // and the same as the working directory
      expect(() =>
        build(join(aside, 'app'), ['--lockfile', join(plain, 'yarn.lock')])
      ).toThrow(/is not the public npm registry/);
    });

    it('next to the lockfile, when the working directory says a public one', () => {
      const dir = project({
        'repo/yarn.lock': BERRY,
        'repo/.yarnrc.yml': server(CORP),
        'repo/app/.yarnrc.yml': server('https://registry.npmjs.org'),
      });
      expect(() =>
        build(dir, ['--lockfile', join(dir, '../yarn.lock')])
      ).toThrow(/is not the public npm registry/);
    });

    it.each([
      ['the lockfile', 'repo/yarn.lock', '../yarn.lock', 'repo', 'repo/app'],
      [
        'the working directory',
        'repo/lib/yarn.lock',
        '../lib/yarn.lock',
        'repo/app',
        'repo/lib',
      ],
    ])('next to %s only', (_, lock, arg, corp, open) => {
      const dir = project({
        [lock]: BERRY,
        [`${corp}/.yarnrc.yml`]: server(CORP),
        [`${open}/.yarnrc.yml`]: server('https://registry.npmjs.org'),
        'repo/app/x': '',
      });
      expect(() => build(dir, ['--lockfile', join(dir, arg)])).toThrow(
        /is not the public npm registry/
      );
    });

    it('of a lockfile that starts with a byte order mark', () => {
      const bare = BERRY.slice(BERRY.indexOf('__metadata:'));
      for (const mark of ['', '\uFEFF']) {
        const dir = project({
          [LOCK]: mark + bare,
          'repo/app/.yarnrc.yml': server(CORP),
        });
        expect(() => build(dir)).toThrow(/is not the public npm registry/);
      }
    });

    it('that may come from a file with variables, which is not read', () => {
      const env = { REG: 'https://registry.npmjs.org' };
      const files = {
        [LOCK]: BERRY,
        'repo/.yarnrc.yml': server('${REG}'),
      };
      expect(build(project(files), [], env).components).toHaveLength(25);
      const secret = { 'repo/.env.yarn': 'REG=hunter2\n' };
      expect(() => build(project({ ...files, ...secret }), [], env)).toThrow(
        /yarn may take its value from .*\.env\.yarn, which this check does not read/
      );
      const named = {
        'repo/app/.yarnrc.yml': 'injectEnvironmentFiles:\n  - .corp-env\n',
      };
      expect(() => build(project({ ...files, ...named }), [], env)).toThrow(
        /the files of injectEnvironmentFiles/
      );
      const { 'repo/.yarnrc.yml': rc } = files;
      expect(() =>
        build(project({ [LOCK]: BERRY, 'repo/.yarnrc.yml': rc }), [], {
          ...env,
          YARN_INJECT_ENVIRONMENT_FILES: '.env',
        })
      ).toThrow(/the files of injectEnvironmentFiles/);
      // no registry has a variable in it: nothing to ask
      expect(
        build(project({ [LOCK]: BERRY, ...secret }), [], env).components
      ).toHaveLength(25);
    });

    it('unless it is declared as a mirror', () => {
      const dir = project({ [LOCK]: BERRY, 'repo/.yarnrc.yml': server(CORP) });
      expect(build(dir, ['--registry-mirror', CORP]).components).toHaveLength(
        25
      );
    });

    it('and so does one that names a variable that is not set', () => {
      const dir = project({
        [LOCK]: BERRY,
        '.yarnrc.yml': server('${CORP_REGISTRY}'),
      });
      expect(() => build(dir, [], {})).toThrow(
        /\.yarnrc\.yml: line 1 uses the environment variable CORP_REGISTRY, which is not set/
      );
      expect(() => build(dir, [], { CORP_REGISTRY: CORP })).toThrow(
        /the default registry is not the public npm registry/
      );
      expect(
        build(dir, [], { CORP_REGISTRY: 'https://registry.npmjs.org' })
          .components
      ).toHaveLength(25);
    });

    it('and the nearest file wins', () => {
      const dir = project({
        [LOCK]: BERRY,
        '.yarnrc.yml': server(CORP),
        'repo/app/.yarnrc.yml': server('https://registry.yarnpkg.com'),
      });
      expect(build(dir).components).toHaveLength(25);
    });
  });

  describe('the packages of a scope with a private registry are not sent', () => {
    it.each([
      ['next to the lockfile', { 'repo/app/.yarnrc.yml': SCOPE }],
      ['in a parent directory', { '.yarnrc.yml': SCOPE }],
    ])('%s', (_, files) => {
      const body = build(project({ [LOCK]: PRIVATE, ...files }));
      expect(JSON.stringify(body)).not.toMatch(/corp|hunter2/);
      expect(body.skipped['excludedScope']).toBe(1);
      expect(body.components).toHaveLength(25);
    });

    it.each([
      [
        'the lockfile',
        'repo/yarn.lock',
        '../yarn.lock',
        'repo/.yarnrc.yml',
        'repo/app/.yarnrc.yml',
      ],
      [
        'the working directory',
        'repo/lib/yarn.lock',
        '../lib/yarn.lock',
        'repo/app/.yarnrc.yml',
        'repo/lib/.yarnrc.yml',
      ],
    ])(
      'next to %s, when the other one says a public registry',
      (_, lock, arg, corp, open) => {
        const dir = project({
          [lock]: PRIVATE,
          [corp]: SCOPE,
          [open]: SCOPE.replace(CORP, 'https://registry.npmjs.org'),
          'repo/app/x': '',
        });
        const body = build(dir, ['--lockfile', join(dir, arg)]);
        expect(JSON.stringify(body)).not.toContain('corp');
        expect(body.skipped['excludedScope']).toBe(1);
      }
    );

    it('in the home directory', () => {
      writeFileSync(join(home, '.yarnrc.yml'), SCOPE);
      expect(JSON.stringify(build(project({ [LOCK]: PRIVATE })))).not.toMatch(
        /corp|hunter2/
      );
    });

    it('nor those of --exclude-scope', () => {
      const dir = project({ [LOCK]: PRIVATE });
      expect(
        JSON.stringify(build(dir, ['--exclude-scope', '@corp']))
      ).not.toContain('corp');
      expect(JSON.stringify(build(dir))).toContain('@corp/secret');
    });
  });

  it('stops when a .yarnrc.yml cannot be read, and does not quote it', () => {
    const dir = project({
      [LOCK]: BERRY,
      'repo/.yarnrc.yml': 'npmScopes: {hunter2: {}}\n',
    });
    expect(() => build(dir)).toThrow(
      /^\/.*\/repo\/\.yarnrc\.yml: line 1 could not be read\. Write npmRegistryServer/
    );
    expect(() => build(dir)).not.toThrow(/hunter2/);
    expect(() =>
      build(project({ [LOCK]: BERRY }), [], {
        YARN_NPM_REGISTRY_SERVER: 'hunter2',
      })
    ).toThrow(/^YARN_NPM_REGISTRY_SERVER is not the URL of a registry$/);
    const folder = project({ [LOCK]: BERRY, 'repo/.yarnrc.yml/x': '' });
    expect(() => build(folder)).toThrow(/cannot read .*\.yarnrc\.yml/);
  });

  it('a classic lockfile says where each package is from: the setting does not stop it', () => {
    const dir = project({
      [LOCK]: fixture('yarn-1.22.22'),
      'repo/app/.npmrc': `registry=${CORP}\n`,
      'repo/app/.yarnrc.yml': server(CORP),
    });
    expect(build(dir).components).toHaveLength(9);
  });

  it('refuses the options of other ecosystems', () => {
    const dir = project({ [LOCK]: BERRY });
    expect(() => build(dir, ['--index-mirror', CORP])).toThrow(
      /--index-mirror/
    );
    expect(() => build(dir, ['--crates-io-mirror'])).toThrow(
      /--crates-io-mirror/
    );
  });
});

// @vitest-environment node
// The public registry, or a declared mirror, is the same registry however its URL is written (`:443`, the case of the
// host). What ceviora-check sends must not depend on that: another spelling must neither hide a private registry that
// is set elsewhere (its names would be sent) nor stop the check.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async original => {
  const os = { ...(await original<object>()), homedir: () => home.dir };
  return { ...os, default: os };
});
beforeEach(() => {
  home.dir = tempDir('ceviora-spellings-home-');
});

const PUBLIC = 'https://registry.npmjs.org';
const OTHER = ['https://registry.npmjs.org:443', 'https://REGISTRY.npmjs.org/'];
const CORP = 'https://npm.corp.example/';
const YARN = `${readFileSync(
  join(process.cwd(), 'tests/fixtures/yarn-lockfiles/yarn-4.19.0.lock'),
  'utf8'
)}
"@corp/secret@npm:^1.0.0":
  version: 1.0.0
  resolution: "@corp/secret@npm:1.0.0"
  languageName: node
  linkType: hard
`;
const PNPM = `lockfileVersion: '9.0'

packages:

  '@corp/secret@1.0.0':
    resolution: {integrity: sha512-aaaa}

  left-pad@1.3.0:
    resolution: {integrity: sha512-bbbb}
`;

interface Said {
  /** The default registry, and the registry of the scope @corp. */
  all?: string;
  corp?: string;
}
const yarnrc = ({ all, corp }: Said) =>
  (all ? `npmRegistryServer: "${all}"\n` : '') +
  (corp ? `npmScopes:\n  corp:\n    npmRegistryServer: "${corp}"\n` : '');
const npmrc = ({ all, corp }: Said) =>
  (all ? `registry=${all}\n` : '') + (corp ? `@corp:registry=${corp}\n` : '');

/** What becomes of @corp/secret and of the rest, with settings in the working directory and next to the lockfile. */
function outcome(
  kind: 'yarn' | 'pnpm',
  here: Said,
  below: Said,
  env: Record<string, string> = {},
  args: string[] = []
) {
  const dir = tempDir('ceviora-spellings-');
  const [lock, text, settings, write] =
    kind === 'yarn'
      ? (['yarn.lock', YARN, '.yarnrc.yml', yarnrc] as const)
      : (['pnpm-lock.yaml', PNPM, '.npmrc', npmrc] as const);
  const file = (path: string, content: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  file(`sub/${lock}`, text);
  file(settings, write(here));
  file(`sub/${settings}`, write(below));
  try {
    const { components } = buildRequest(
      parseArgs([
        '--ref',
        'main',
        '--lockfile',
        join(dir, 'sub', lock),
        ...args,
      ]),
      dir,
      env,
      () => {}
    );
    return components.some((c: { name: string }) => c.name === '@corp/secret')
      ? 'all of them sent'
      : 'the scope not sent';
  } catch (error) {
    return /default registry is not the public/.test((error as Error).message)
      ? 'stopped'
      : String(error);
  }
}

describe.each(OTHER)('the public registry written as %s', url => {
  it('does not hide the private default registry of another .yarnrc.yml', () => {
    expect(outcome('yarn', { all: url }, { all: CORP })).toBe('stopped');
    expect(outcome('yarn', { all: CORP }, { all: url })).toBe('stopped');
  });

  it('does not hide the private registry of a scope in another .yarnrc.yml', () => {
    expect(outcome('yarn', { corp: CORP }, { corp: url })).toBe(
      'the scope not sent'
    );
    expect(outcome('yarn', { corp: url }, { corp: CORP })).toBe(
      'the scope not sent'
    );
  });

  it('does not hide the private one of two environment variables', () => {
    expect(
      outcome(
        'yarn',
        {},
        {},
        { YARN_NPM_REGISTRY_SERVER: url, yarn_npm_registry_server: CORP }
      )
    ).toBe('stopped');
  });

  it('alone is the public registry', () => {
    for (const kind of ['yarn', 'pnpm'] as const)
      expect(outcome(kind, { all: url, corp: url }, { all: url })).toBe(
        'all of them sent'
      );
  });

  it.each(['yarn', 'pnpm'] as const)(
    '%s: gives what the usual spelling gives, for every combination of settings',
    kind => {
      const said = [undefined, PUBLIC, CORP];
      const differ: string[] = [];
      for (const a of said)
        for (const b of said)
          for (const c of said)
            for (const d of said) {
              const read = (spelling: string) => {
                const as = (u?: string) => (u === PUBLIC ? spelling : u);
                return outcome(
                  kind,
                  { all: as(a), corp: as(b) },
                  { all: as(c), corp: as(d) }
                );
              };
              if (read(url) !== read(PUBLIC))
                differ.push([a, b, c, d].map(u => u ?? '-').join(' '));
            }
      expect(differ).toEqual([]);
    },
    30_000
  );
});

it('a declared mirror in another spelling does not hide a private registry of the same host', () => {
  const mirror = 'https://nexus.corp.example/npm-public';
  const spelled = 'https://nexus.corp.example:443/npm-public/';
  const args = ['--registry-mirror', mirror];
  const below = { all: 'https://nexus.corp.example/npm-private' };
  expect(outcome('yarn', { all: spelled }, below, {}, args)).toBe('stopped');
  expect(outcome('yarn', { all: spelled }, {}, {}, args)).toBe(
    'all of them sent'
  );
});

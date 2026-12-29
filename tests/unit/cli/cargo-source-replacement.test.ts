import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

const LOCK = readFileSync(
  join(resolve('tests/fixtures/cargo-lockfiles'), 'v4', 'Cargo.lock'),
  'utf8'
);
const REPLACING = `[source.crates-io]\nreplace-with = "corp-mirror"\n\n[source.corp-mirror]\nregistry = "https://internal.corp.example/index-secret-9f3"\n`;
const SECRETS = ['corp-mirror', 'internal.corp.example', 'index-secret-9f3'];

const dir = (prefix: string) => tempDir(`ceviora-${prefix}-`);
const write = (root: string, file: string, content: string | null) => {
  if (content === null) mkdirSync(join(root, file), { recursive: true });
  else {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
};

interface Setup {
  /** Files under the lockfile's project directory. */
  lockDir?: Record<string, string | null>;
  /** Files under a working directory that is not the lockfile's. */
  cwdDir?: Record<string, string | null>;
  /** Files under CARGO_HOME. */
  home?: Record<string, string | null>;
  /** The lockfile goes in a subdirectory `sub` of the project directory. */
  nested?: boolean;
  lock?: string;
  args?: string[];
}
function run(setup: Setup) {
  const project = dir('proj');
  const cwd = setup.cwdDir ? dir('cwd') : project;
  const home = dir('home');
  for (const [f, c] of Object.entries(setup.lockDir ?? {}))
    write(project, f, c);
  for (const [f, c] of Object.entries(setup.cwdDir ?? {})) write(cwd, f, c);
  for (const [f, c] of Object.entries(setup.home ?? {})) write(home, f, c);
  const lockfile = setup.nested
    ? join(project, 'sub', 'Cargo.lock')
    : join(project, 'Cargo.lock');
  write(
    project,
    setup.nested ? 'sub/Cargo.lock' : 'Cargo.lock',
    setup.lock ?? LOCK
  );
  return () =>
    buildRequest(
      parseArgs(
        ['--ref', 'main', '--lockfile', lockfile, ...(setup.args ?? [])],
        {}
      ),
      cwd,
      { CARGO_HOME: home },
      () => {}
    );
}

describe('Cargo.lock and source replacement', () => {
  it('stops at a [source.crates-io] replace-with, names the flag, and never prints what the file holds', () => {
    const build = run({ lockDir: { '.cargo/config.toml': REPLACING } });
    expect(build).toThrow(/--crates-io-mirror/);
    expect(build).toThrow(/replace-with in .*\.cargo\/config\.toml/);
    try {
      build();
    } catch (error) {
      for (const secret of SECRETS)
        expect((error as Error).message).not.toContain(secret);
    }
  });

  it.each([
    [
      'a dotted key',
      {
        lockDir: {
          '.cargo/config.toml': 'source.crates-io.replace-with = "x"\n',
        },
      },
    ],
    [
      'an inline table',
      {
        lockDir: {
          '.cargo/config.toml':
            '[source]\ncrates-io = { replace-with = "x" }\n',
        },
      },
    ],
    [
      'the old file name .cargo/config',
      { lockDir: { '.cargo/config': REPLACING } },
    ],
    [
      'a parent directory of the lockfile',
      { nested: true, lockDir: { '.cargo/config.toml': REPLACING } },
    ],
    [
      'a working directory that is not the lockfile directory',
      { cwdDir: { '.cargo/config.toml': REPLACING } },
    ],
    ['$CARGO_HOME/config.toml', { home: { 'config.toml': REPLACING } }],
    ['$CARGO_HOME/config', { home: { config: REPLACING } }],
  ] as [string, Setup][])('stops at a replace-with in %s', (_label, setup) => {
    expect(run(setup)).toThrow(/Cargo replaces a source/);
  });

  it('passes with --crates-io-mirror, with the same components, and opens no configuration file', () => {
    const plain = run({})();
    const flagged = run({
      lockDir: { '.cargo/config.toml': REPLACING },
      args: ['--crates-io-mirror'],
    })();
    expect(flagged.components).toEqual(plain.components);
    expect(flagged.components.length).toBeGreaterThan(0);
    // a directory where a file should be would be an error if the file were opened
    expect(
      run({
        lockDir: { '.cargo/config.toml': null },
        args: ['--crates-io-mirror'],
      })().components
    ).toEqual(plain.components);
  });

  it.each([
    ['a [target] table', '[target.\'cfg(unix)\']\nlinker = "cc"\n'],
    ['a dotted key', 'build.jobs = 4\n'],
    ['a multi-line string without it', 'key = """\nsome text\n"""\n'],
    [
      'a commented replace-with',
      '# replace-with = "x"\n   # [source.crates-io] replace-with\n',
    ],
    [
      'a named registry alone',
      '[registries.corp]\nindex = "https://internal.corp.example/index"\n',
    ],
  ])('does not stop at %s', (_label, config) => {
    expect(
      run({ lockDir: { '.cargo/config.toml': config } })().components.length
    ).toBeGreaterThan(0);
  });

  it.each([
    ['a directory where the file should be', { '.cargo/config.toml': null }],
    [
      'a file over 1 MiB',
      { '.cargo/config.toml': `# ${'x'.repeat(1024 * 1024)}\n` },
    ],
  ])('cannot be checked when the configuration is %s', (_label, files) => {
    const build = run({ lockDir: files });
    expect(build).toThrow(
      /cannot read .*\.cargo\/config\.toml to see whether Cargo replaces crates\.io/
    );
    expect(build).toThrow(/--crates-io-mirror/);
  });

  it('does not look at a lock with no crates.io component', () => {
    expect(
      run({
        lock: 'version = 4\n',
        lockDir: { '.cargo/config.toml': REPLACING },
      })().components
    ).toEqual([]);
  });

  it.each(['pnpm-lock.yaml', 'uv.lock'])(
    'refuses --crates-io-mirror with %s',
    name => {
      const project = dir('other');
      writeFileSync(join(project, name), 'x');
      expect(() =>
        buildRequest(
          parseArgs(
            [
              '--ref',
              'main',
              '--lockfile',
              join(project, name),
              '--crates-io-mirror',
            ],
            {}
          ),
          project,
          {},
          () => {}
        )
      ).toThrow(/--crates-io-mirror is for Cargo\.lock only/);
    }
  );
});

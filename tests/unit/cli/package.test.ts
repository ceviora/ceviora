// @vitest-environment node
// What is published to npm (ADR-0024 user confirmation 3, SEC-7): no runtime dependency, no install script, only the
// allowlisted files, and a tarball in which every bin can start. `npm pack` here never touches the network.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const cliDir = join(root, 'cli');
const manifest = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'ceviora-cli-pack-'));

const BINS = [
  'ceviora-check',
  'ceviora-issues',
  'ceviora-workflows',
  'ceviora-credentials',
  'ceviora-vendors',
  'ceviora-replay',
];

// The only shapes a published file may have. A new top-level file or directory has to be added here on purpose.
const ALLOWED = [
  /^package\.json$/,
  /^README\.md$/,
  /^LICENSE(\.[A-Za-z]+)?$/,
  /^ceviora-check\.mjs$/,
  /^bin\/[a-z-]+\.mjs$/,
  /^lib\/[a-z-]+\.mjs$/,
  /^dist\/ceviora-workflows\.mjs$/,
  /^dist\/ceviora-replay\.mjs$/,
  /^incidents\/[a-z0-9-]+\.json$/,
  /^dist\/LICENSE\.yaml$/,
];
// Shapes that must never be published, whatever the allowlist says.
const FORBIDDEN = [
  /(^|\/)\.env/,
  /\.(pem|key|p12|pfx|jks|map|log)$/i,
  /(^|\/)(id_rsa|id_ed25519|\.npmrc|\.netrc)/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)(__tests__|tests?|fixtures?|node_modules|coverage)\//,
  /(^|\/)\.ceviora-credentials-ignore$/,
  /\.tgz$/,
];

function run(command: string, args: string[], cwd: string, env = {}) {
  return spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      npm_config_cache: join(scratch, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
      ...env,
    },
    timeout: 120_000,
  });
}

describe('cli/package.json', () => {
  it('has no runtime dependencies and no lifecycle scripts', () => {
    expect(manifest.dependencies).toEqual({});
    for (const key of [
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundledDependencies',
      'bundleDependencies',
    ]) {
      expect(manifest[key], key).toBeUndefined();
    }
    // no `scripts` at all: not even a preinstall / install / postinstall / prepare that could run on `npm install`
    expect(manifest.scripts).toBeUndefined();
    expect(existsSync(join(cliDir, 'binding.gyp'))).toBe(false); // node-gyp would add an implicit install script
  });

  it('is an ES module package with the metadata a registry page needs', () => {
    expect(manifest.name).toMatch(/^@ceviora\/[a-z-]+$/);
    expect(manifest.type).toBe('module');
    expect(manifest.license).toBe('MIT');
    expect(manifest.engines.node).toBeTruthy();
    expect(manifest.repository.url).toMatch(/^git\+https:\/\/github\.com\//);
    expect(manifest.repository.directory).toBe('cli');
    expect(manifest.private).toBeUndefined();
    expect(manifest.publishConfig).toEqual({
      access: 'public',
      provenance: true,
    });
  });

  it('registers the six commands', () => {
    expect(Object.keys(manifest.bin).sort()).toEqual([...BINS].sort());
  });

  it('points every bin at a file that is built or committed and that `files` lets through', () => {
    const excluded: string[] = manifest.files
      .filter((f: string) => f.startsWith('!'))
      .map((f: string) => f.slice(1));
    const included: string[] = manifest.files.filter(
      (f: string) => !f.startsWith('!')
    );
    for (const [name, target] of Object.entries<string>(manifest.bin)) {
      expect(target.startsWith('./'), name).toBe(false);
      expect(excluded, name).not.toContain(target);
      expect(
        included.some(
          entry => target === entry || target.startsWith(`${entry}/`)
        ),
        `${name} -> ${target} is not covered by "files"`
      ).toBe(true);
    }
    // the workflow audit imports `yaml`: only the bundle can run once installed
    expect(manifest.bin['ceviora-workflows']).toBe(
      'dist/ceviora-workflows.mjs'
    );
    expect(manifest.bin['ceviora-replay']).toBe('dist/ceviora-replay.mjs');
  });

  it('keeps `files` an allowlist of known entries', () => {
    const included: string[] = manifest.files.filter(
      (f: string) => !f.startsWith('!')
    );
    expect(included.sort()).toEqual(
      [
        'LICENSE*',
        'README.md',
        'bin',
        'ceviora-check.mjs',
        'dist',
        'incidents',
        'lib',
      ].sort()
    );
  });
});

describe('npm pack (no network)', () => {
  let packed: string[] = [];
  let tarball = '';

  beforeAll(() => {
    const build = run(
      process.execPath,
      [join(root, 'scripts', 'build-cli.mjs')],
      root
    );
    expect(build.status, build.stderr).toBe(0);

    const dry = run(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts'],
      cliDir
    );
    expect(dry.status, dry.stderr).toBe(0);
    packed = (JSON.parse(dry.stdout)[0].files as { path: string }[]).map(
      f => f.path
    );

    const real = run(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch],
      cliDir
    );
    expect(real.status, real.stderr).toBe(0);
    tarball = join(scratch, JSON.parse(real.stdout)[0].filename);
  }, 180_000);

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('contains only allowlisted files', () => {
    expect(packed.length).toBeGreaterThan(0);
    const unexpected = packed.filter(p => !ALLOWED.some(re => re.test(p)));
    expect(unexpected).toEqual([]);
  });

  it('contains no test, secret-shaped or editor file', () => {
    const bad = packed.filter(p => FORBIDDEN.some(re => re.test(p)));
    expect(bad).toEqual([]);
  });

  it('contains what the commands need', () => {
    for (const required of [
      'package.json',
      'README.md',
      'LICENSE',
      'ceviora-check.mjs', // bin/ceviora-check.mjs imports ../ceviora-check.mjs
      'dist/ceviora-workflows.mjs',
      'dist/ceviora-replay.mjs',
      'dist/LICENSE.yaml', // ISC licence of the bundled yaml
      'incidents/tj-actions-changed-files-2025-03.json',
      'lib/findings.mjs',
      'bin/ceviora-check.mjs',
      'bin/ceviora-issues.mjs',
      'bin/ceviora-credentials.mjs',
      'bin/ceviora-vendors.mjs',
    ]) {
      expect(packed, required).toContain(required);
    }
    // not runnable without `yaml`, and superseded by the bundle
    expect(packed).not.toContain('bin/ceviora-workflows.mjs');
    expect(packed).not.toContain('lib/workflow-audit.mjs');
    expect(packed).not.toContain('bin/ceviora-replay.mjs');
    expect(packed.filter(p => p.startsWith('lib/replay-'))).toEqual([]);
  });

  it('has a bundle that imports nothing outside node:', () => {
    for (const name of ['ceviora-workflows', 'ceviora-replay']) {
      const bundle = readFileSync(join(cliDir, 'dist', `${name}.mjs`), 'utf8');
      expect(bundle.startsWith('#!/usr/bin/env node\n'), name).toBe(true);
      const specifiers = [
        ...bundle.matchAll(/^\s*import\s[^'"\n]*['"]([^'"]+)['"]/gm),
        ...bundle.matchAll(/(?:\b|__)require\(\s*['"]([^'"]+)['"]/g),
      ].map(m => m[1]);
      // `node:` specifiers, and bare Node built-ins (the bundled CommonJS `yaml` uses `require("process")`)
      const builtins = new Set(builtinModules);
      expect(
        specifiers.filter(s => !s.startsWith('node:') && !builtins.has(s))
      ).toEqual([]);
    }
  });

  it('starts every bin from the extracted tarball', () => {
    const dir = join(scratch, 'extract');
    expect(run('mkdir', ['-p', dir], scratch).status).toBe(0);
    const untar = run('tar', ['-xzf', tarball, '-C', dir], scratch);
    expect(untar.status, untar.stderr).toBe(0);

    const pkg = join(dir, 'package');
    const extracted = JSON.parse(
      readFileSync(join(pkg, 'package.json'), 'utf8')
    );
    for (const name of BINS) {
      const file = join(pkg, extracted.bin[name]);
      expect(existsSync(file), name).toBe(true);
      // an empty directory: nothing to scan, no lockfile. Only a missing module would be a packaging bug.
      const empty = join(scratch, `empty-${name}`);
      run('mkdir', ['-p', empty], scratch);
      const result = run(process.execPath, [file, '--help'], empty);
      const output = `${result.stdout}${result.stderr}`;
      expect(output, name).not.toMatch(
        /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/
      );
      expect([0, 2], `${name}: ${output}`).toContain(result.status);
    }
  });
});

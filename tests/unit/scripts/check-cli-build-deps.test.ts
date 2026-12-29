/**
 * scripts/check-cli-build-deps.mjs: the checks of the release build of @ceviora/cli (versions pinned, every installed
 * package in pnpm-lock.yaml with the same integrity, npm new enough). One case reads the repository's real pnpm-lock.yaml;
 * the others use small fixtures.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'check-cli-build-deps.mjs');
const I = (c: string) => `sha512-${c.repeat(86)}==`;

describe('check-cli-build-deps.mjs', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-build-deps-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });
  const write = (name: string, content: unknown) => {
    const p = join(dir, name);
    writeFileSync(
      p,
      typeof content === 'string' ? content : JSON.stringify(content)
    );
    return p;
  };
  const pkg = (esbuild = '0.28.2', yaml = '2.9.1') =>
    write('package.json', {
      devDependencies: { esbuild },
      dependencies: { yaml },
    });
  const pnpmLock = (overrides: Record<string, string> = {}) => {
    const ints: Record<string, string> = {
      'esbuild@0.28.2': I('a'),
      "'@esbuild/linux-x64@0.28.2'": I('b'),
      'yaml@2.9.1': I('c'),
      ...overrides,
    };
    return write(
      'pnpm-lock.yaml',
      "lockfileVersion: '9.0'\n\npackages:\n\n" +
        Object.entries(ints)
          .map(
            ([k, v]) =>
              `  ${k}:\n    resolution: {integrity: ${v}}\n    engines: {node: '>=18'}\n`
          )
          .join('\n') +
        '\nsnapshots:\n\n  yaml@2.9.1: {}\n'
    );
  };
  const npmLock = (
    extra: Record<string, unknown> = {},
    linuxIntegrity = I('b')
  ) =>
    write('package-lock.json', {
      packages: {
        '': { name: 'build' },
        'node_modules/esbuild': { version: '0.28.2', integrity: I('a') },
        'node_modules/@esbuild/linux-x64': {
          version: '0.28.2',
          integrity: linuxIntegrity,
        },
        'node_modules/yaml': { version: '2.9.1', integrity: I('c') },
        ...extra,
      },
    });

  it('passes pinned versions and a matching lock (RC 0), and --versions prints both versions', () => {
    const r = run(pkg(), pnpmLock(), npmLock());
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const v = run('--versions', pkg());
    expect(v.status).toBe(0);
    expect(v.stdout.trim()).toBe('0.28.2 2.9.1');
  });

  it('checks the real pnpm-lock.yaml: the pinned versions of package.json and their integrity are in it', () => {
    const real = JSON.parse(
      spawnSync('node', ['-p', "JSON.stringify(require('./package.json'))"], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout
    ) as {
      dependencies: { yaml: string };
      devDependencies: { esbuild: string };
    };
    const lock = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
    const esb = real.devDependencies.esbuild;
    const yml = real.dependencies.yaml;
    const integrity = (name: string, version: string) =>
      lock.match(
        new RegExp(
          `^  '?${(name + '@' + version).replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}'?:\\n    resolution: \\{integrity: (sha512-[^,}\\s]+)`,
          'm'
        )
      )?.[1];
    expect(integrity('esbuild', esb)).toBeTruthy();
    expect(integrity('yaml', yml)).toBeTruthy();
    const r = run('--versions', join(ROOT, 'package.json'));
    expect(r.status, r.stderr).toBe(0);
    const ok = run(
      join(ROOT, 'package.json'),
      join(ROOT, 'pnpm-lock.yaml'),
      write('package-lock.json', {
        packages: {
          'node_modules/esbuild': {
            version: esb,
            integrity: integrity('esbuild', esb),
          },
          'node_modules/yaml': {
            version: yml,
            integrity: integrity('yaml', yml),
          },
        },
      })
    );
    expect(ok.status, ok.stderr).toBe(0);
    const bad = run(
      join(ROOT, 'package.json'),
      join(ROOT, 'pnpm-lock.yaml'),
      write('package-lock-bad.json', {
        packages: { 'node_modules/yaml': { version: yml, integrity: I('z') } },
      })
    );
    expect(bad.status).toBe(1);
  });

  it('fails when only one of the two versions is a range', () => {
    for (const [esbuild, yaml, name] of [
      ['^0.28.2', '2.9.1', 'esbuild'],
      ['0.28.2', '~2.9.1', 'yaml'],
    ] as const) {
      const r = run('--versions', pkg(esbuild, yaml));
      expect(r.status, name).toBe(1);
      expect(r.stderr).toContain(`${name} must be pinned to an exact version`);
      expect(run(pkg(esbuild, yaml), pnpmLock(), npmLock()).status).toBe(1);
    }
  });

  it('fails when only the integrity of a platform package (@esbuild/linux-x64) differs', () => {
    const r = run(pkg(), pnpmLock(), npmLock({}, I('x')));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /@esbuild\/linux-x64@0\.28\.2: the integrity differs/
    );
    expect(r.stderr).not.toMatch(/esbuild@0\.28\.2: the integrity/);
  });

  it('fails when npm installed a package that pnpm-lock.yaml does not have, or one without an integrity', () => {
    const extra = run(
      pkg(),
      pnpmLock(),
      npmLock({
        'node_modules/left-pad': { version: '1.3.0', integrity: I('d') },
      })
    );
    expect(extra.status).toBe(1);
    expect(extra.stderr).toMatch(/left-pad@1\.3\.0: not in pnpm-lock\.yaml/);
    const none = run(
      pkg(),
      pnpmLock(),
      npmLock({ 'node_modules/yaml': { version: '2.9.1' } })
    );
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(
      /yaml@2\.9\.1: package-lock\.json has no integrity/
    );
  });

  it('is a usage error (exit 2) for wrong arguments, and a failure for an unreadable input', () => {
    expect(run().status).toBe(2);
    expect(run('--versions').status).toBe(2);
    expect(run(pkg(), join(dir, 'missing.yaml'), npmLock()).status).toBe(1);
  });

  it.each([
    ['11.5.0', 1],
    ['11.5.1', 0],
    ['11.4.9', 1],
    ['11.20.0', 0],
    ['12.0.0', 0],
    ['10.9.9', 1],
    ['not-a-version', 1],
  ])('--check-npm %s exits %i', (version, code) => {
    expect(run('--check-npm', version).status).toBe(code);
  });
});

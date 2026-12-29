import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import {
  LOCKFILE_NAMES,
  MAX_LINE_CHARS,
  findLockfile,
  parseLockfile,
} from '@/app/lib/github-app/lockfile';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const pnpm = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1
      aliased:
        specifier: npm:evil@1.0.0
        version: evil@1.0.0
    devDependencies:
      vitest:
        specifier: ^5.0.0
        version: 5.1.0

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}

  evil@1.0.0:
    resolution: {integrity: sha512-e}

  vitest@5.1.0:
    resolution: {integrity: sha512-v}

  'lodash@4.17.21':
    resolution: {integrity: sha512-l}

  fromgit@1.0.0:
    resolution: {tarball: https://example.test/fromgit.tgz}

snapshots:

  keyv@5.5.1: {}
  evil@1.0.0: {}
  vitest@5.1.0:
    dependencies:
      lodash: 4.17.21
  lodash@4.17.21: {}
`;

const packageLock = JSON.stringify({
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': {
      dependencies: { react: '^19.0.0' },
      devDependencies: { vitest: '^5' },
    },
    'node_modules/react': {
      version: '19.3.1',
      resolved: 'https://registry.npmjs.org/react/-/react-19.3.1.tgz',
      integrity: 'sha512-r',
    },
    'node_modules/vitest': {
      version: '5.1.0',
      dev: true,
      resolved: 'https://registry.npmjs.org/vitest/-/vitest-5.1.0.tgz',
      integrity: 'sha512-v',
    },
    'node_modules/@scope/pkg': {
      version: '2.0.0',
      resolved: 'https://registry.npmjs.org/@scope/pkg/-/pkg-2.0.0.tgz',
      integrity: 'sha512-s',
    },
    'node_modules/gitdep': {
      version: '1.0.0',
      resolved: 'git+ssh://git@github.com/o/gitdep.git#abc',
    },
    'node_modules/internal': {
      version: '3.0.0',
      resolved: 'https://npm.corp.example/internal/-/internal-3.0.0.tgz',
      integrity: 'sha512-i',
    },
  },
});

const dirs: string[] = [];
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

/** What the CLI builds from the same lockfile in a project directory without `.npmrc`. */
function cliRequest(name: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ghapp-lock-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), content);
  vi.stubEnv('HOME', dir);
  try {
    return buildRequest(parseArgs(['--ref', 'main'], {}), dir, {});
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('lockfile wrapper over the CLI parser', () => {
  it.each([
    ['pnpm-lock.yaml', 'pnpm-lock', pnpm],
    ['package-lock.json', 'package-lock', packageLock],
  ] as const)(
    '%s: the same components and skipped counts as the CLI',
    (name, kind, content) => {
      const cli = cliRequest(name, content);
      const parsed = parseLockfile(kind, content);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(cli.lockfileKind).toBe(kind);
      expect(parsed.components).toEqual(cli.components);
      expect(parsed.skipped).toEqual(cli.skipped);
      expect(parsed.components.length).toBeGreaterThan(0);
      // And the server's own schema accepts what comes out
      expect(
        CheckRequestSchema.safeParse({
          ref: 'main',
          lockfileKind: kind,
          components: parsed.components,
          skipped: parsed.skipped,
        }).success
      ).toBe(true);
    }
  );

  it('reads an alias under the real package name and does not send git or private-registry entries', () => {
    const parsed = parseLockfile('pnpm-lock', pnpm);
    if (!parsed.ok) throw new Error('unreachable');
    expect(parsed.components.map(c => `${c.name}@${c.version}`)).toContain(
      'evil@1.0.0'
    );
    expect(JSON.stringify(parsed)).not.toContain('example.test');
  });

  it('a version of the format that is not understood is unsupported, not an empty result', () => {
    expect(
      parseLockfile('pnpm-lock', "lockfileVersion: '3.0'\n")
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(parseLockfile('package-lock', 'not json')).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
    expect(
      parseLockfile('package-lock', JSON.stringify({ lockfileVersion: 1 }))
    ).toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('prefers pnpm-lock.yaml over package-lock.json, as the CLI does', () => {
    expect(LOCKFILE_NAMES.map(l => l.name)).toEqual([
      'pnpm-lock.yaml',
      'package-lock.json',
    ]);
  });
});

const gitOnly = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      fromgit:
        specifier: github:o/r
        version: 1.0.0

packages:

  fromgit@1.0.0:
    resolution: {tarball: https://example.test/fromgit.tgz}

snapshots:

  fromgit@1.0.0: {}
`;

describe('the same judgement as the CLI', () => {
  it('a lockfile with nothing checkable but something skipped: the CLI throws, the wrapper says unsupported', () => {
    expect(() => cliRequest('pnpm-lock.yaml', gitOnly)).toThrow(
      /no package of the lockfile can be checked/
    );
    expect(parseLockfile('pnpm-lock', gitOnly)).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
  });

  it.each([
    ['pnpm-lock.yaml', "lockfileVersion: '3.0'\n"],
    ['package-lock.json', 'not json'],
    ['package-lock.json', JSON.stringify({ lockfileVersion: 1 })],
  ])(
    '%s that the CLI refuses is unsupported in the wrapper',
    (name, content) => {
      expect(() => cliRequest(name, content)).toThrow();
      expect(
        parseLockfile(
          name === 'pnpm-lock.yaml' ? 'pnpm-lock' : 'package-lock',
          content
        )
      ).toMatchObject({ ok: false, reason: 'unsupported' });
    }
  );
});

describe('time and size bounds (SEC-1)', () => {
  const withLine = (line: string) =>
    pnpm.replace('packages:\n', `packages:\n\n  ${line}\n`);

  it('a line of 200,000 spaces followed by x is refused at once', () => {
    const started = process.threadCpuUsage();
    const result = parseLockfile(
      'pnpm-lock',
      withLine(`${' '.repeat(200_000)}x`)
    );
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });

  it('a line at the limit is still parsed, and fast (the CLI parser no longer backtracks on trailing spaces)', () => {
    const started = process.threadCpuUsage();
    const content = pnpm.replace(
      '  keyv@5.5.1:\n',
      `  keyv@5.5.1:${' '.repeat(MAX_LINE_CHARS - 20)}\n`
    );
    const result = parseLockfile('pnpm-lock', content);
    expect(result.ok).toBe(true);
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });

  it('the CLI parser itself no longer takes quadratic time on a line of spaces', () => {
    const body = `${' '.repeat(180_000)}x\n`;
    const dir = mkdtempSync(join(tmpdir(), 'ghapp-slow-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      pnpm.replace('packages:\n', `packages:\n${body}`)
    );
    vi.stubEnv('HOME', dir);
    const started = process.threadCpuUsage();
    try {
      buildRequest(parseArgs(['--ref', 'main'], {}), dir, {});
    } catch {
      // whatever it concludes, the time is what is measured
    } finally {
      vi.unstubAllEnvs();
    }
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });

  it('a package-lock with a very long string value is read in linear time', () => {
    const big = JSON.parse(packageLock);
    big.packages['node_modules/react'].description =
      ' '.repeat(2_000_000) + 'x';
    const started = process.threadCpuUsage();
    expect(parseLockfile('package-lock', JSON.stringify(big)).ok).toBe(true);
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });
});

describe('which lockfile of a root tree', () => {
  const sha = 'a'.repeat(40);
  const entry = (path: string, type = 'blob') => ({ path, type, sha, size: 5 });
  it('prefers pnpm, then npm; a tree entry of that name is not a lockfile', () => {
    expect(
      findLockfile({
        truncated: false,
        tree: [entry('package-lock.json'), entry('pnpm-lock.yaml')],
      })
    ).toMatchObject({ found: 'file', file: { kind: 'pnpm-lock' } });
    expect(
      findLockfile({ truncated: false, tree: [entry('package-lock.json')] })
    ).toMatchObject({ found: 'file', file: { kind: 'package-lock' } });
    expect(
      findLockfile({
        truncated: false,
        tree: [entry('pnpm-lock.yaml', 'tree')],
      })
    ).toEqual({ found: 'none' });
  });
  it('yarn and other tools are unsupported, a cut tree is truncated, an empty root is none', () => {
    expect(
      findLockfile({ truncated: false, tree: [entry('yarn.lock')] })
    ).toEqual({ found: 'unsupported' });
    expect(
      findLockfile({
        truncated: false,
        tree: [entry('pnpm-lock.yaml'), entry('yarn.lock')],
      })
    ).toMatchObject({ found: 'file' });
    expect(
      findLockfile({ truncated: true, tree: [entry('pnpm-lock.yaml')] })
    ).toEqual({ found: 'truncated' });
    expect(findLockfile({ truncated: false, tree: [] })).toEqual({
      found: 'none',
    });
  });
});

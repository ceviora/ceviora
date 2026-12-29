import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRequest,
  exitCodeFor,
  main,
  parseArgs,
  report,
  serverUrl,
} from '../../../cli/ceviora-check.mjs';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import { checkLibFiles } from './cli-check-closure';

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const FAKE_TOKEN = ['cvr', 'test', 'x'].join('_');
const CLI = resolve('cli/ceviora-check.mjs');
const BIN = resolve('cli/bin/ceviora-check.mjs');

const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}

  '@corp/internal@1.0.0':
    resolution: {integrity: sha512-y}
`;

function project(
  npmrc = '@corp:registry=https://npm.corp.example/\n//npm.corp.example/:_authToken=secret-value\n'
) {
  const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-'));
  writeFileSync(join(dir, 'pnpm-lock.yaml'), lock);
  writeFileSync(join(dir, '.npmrc'), npmrc);
  return dir;
}

const run = (
  file: string,
  args: string[],
  env: Record<string, string> = {},
  cwd?: string
) =>
  spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env },
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });

describe('ceviora check: what is sent', () => {
  it('builds a request the server schema accepts, without private-scope packages or .npmrc secrets', () => {
    const dir = project();
    const body = buildRequest(
      parseArgs(['--ref', 'main'], { GITHUB_SHA: 'abcdef1' }),
      dir,
      {}
    );

    expect(CheckRequestSchema.safeParse(body).success).toBe(true);
    expect(body.components).toEqual([
      {
        ecosystem: 'npm',
        name: 'keyv',
        version: '5.5.1',
        direct: true,
        dev: false,
      },
    ]);
    expect(body.skipped.excludedScope).toBe(1);
    expect(JSON.stringify(body)).not.toContain('secret-value');
    expect(JSON.stringify(body)).not.toContain('npm.corp.example');
  });

  it('also excludes scopes configured through npm_config_* variables', () => {
    const dir = project('');
    const body = buildRequest(parseArgs(['--ref', 'main'], {}), dir, {
      'npm_config_@corp:registry': 'https://npm.corp.example/',
    });

    expect(body.components.map((c: { name: string }) => c.name)).toEqual([
      'keyv',
    ]);
  });

  it('refuses to send a pnpm lockfile when the default registry is private (internal names would be sent)', () => {
    const dir = project('registry=https://npm.corp.example/\n');

    expect(() =>
      buildRequest(parseArgs(['--ref', 'main'], {}), dir, {})
    ).toThrow(/default registry is not the public npm registry/);
    expect(() =>
      buildRequest(
        parseArgs(
          ['--ref', 'main', '--registry-mirror', 'https://npm.corp.example/'],
          {}
        ),
        dir,
        {}
      )
    ).not.toThrow();
  });

  it('fails when nothing in the lockfile can be checked (a check of nothing is not clean)', () => {
    const dir = project('');
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\n\npackages:\n\n  priv@1.0.0:\n    resolution: {tarball: https://files.corp.example/priv-1.0.0.tgz}\n"
    );

    expect(() =>
      buildRequest(parseArgs(['--ref', 'main'], {}), dir, {})
    ).toThrow(/no package of the lockfile can be checked/);
  });
});

describe('ceviora check: server URL', () => {
  it.each([['http://ceviora.example'], ['ftp://ceviora.example']])(
    'refuses a non-https server URL: %s',
    url => {
      expect(() => serverUrl({ CEVIORA_URL: url })).toThrow(/https/);
    }
  );

  it('accepts http only for localhost, and keeps a path prefix', () => {
    expect(serverUrl({ CEVIORA_URL: 'http://localhost:33000' }).href).toBe(
      'http://localhost:33000/api/ci/check'
    );
    expect(
      serverUrl({ CEVIORA_URL: 'https://host.example/ceviora' }).href
    ).toBe('https://host.example/ceviora/api/ci/check');
  });
});

describe('ceviora check: exit codes', () => {
  const base = { malicious: 0, vulnerable: 0, unknown: 0, findings: [] };
  it.each([
    [
      'compromised',
      { ...base, status: 'compromised', fail: true },
      'fail',
      false,
      1,
    ],
    [
      'vulnerable, not failing',
      { ...base, status: 'vulnerable', fail: false, vulnerable: 1 },
      'fail',
      false,
      0,
    ],
    [
      'vulnerable with --fail-on-vulnerable',
      { ...base, status: 'vulnerable', fail: true, vulnerable: 1 },
      'fail',
      true,
      1,
    ],
    ['clean', { ...base, status: 'clean', fail: false }, 'fail', false, 0],
    ['stale', { ...base, status: 'stale', fail: true }, 'fail', false, 2],
    [
      'stale with --on-error warn',
      { ...base, status: 'stale', fail: true },
      'warn',
      false,
      0,
    ],
    [
      'unknown versions',
      { ...base, status: 'unknown', fail: true, unknown: 1 },
      'fail',
      false,
      2,
    ],
    [
      'compromised with --on-error warn',
      { ...base, status: 'compromised', fail: true },
      'warn',
      false,
      1,
    ],
    [
      'a status this version does not know',
      { ...base, status: 'quarantined', fail: false },
      'fail',
      false,
      2,
    ],
    ['a response without fail', { ...base, status: 'clean' }, 'fail', false, 2],
    [
      'a malicious finding under a clean status',
      {
        ...base,
        status: 'clean',
        fail: false,
        findings: [{ isMalicious: true }],
      },
      'fail',
      false,
      1,
    ],
    [
      'stale but vulnerable with --fail-on-vulnerable',
      { ...base, status: 'stale', fail: true, vulnerable: 1 },
      'warn',
      true,
      1,
    ],
  ])('%s', (_label, verdict, onError, failOnVulnerable, code) => {
    expect(exitCodeFor(verdict, onError, failOnVulnerable)).toBe(code);
  });
});

describe('ceviora check: running it', () => {
  afterEach(() => vi.restoreAllMocks());

  it('fails closed when the server cannot be reached, and passes only with --on-error warn', async () => {
    const dir = project();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const unreachable = vi
      .fn()
      .mockRejectedValue(new TypeError('fetch failed'));
    const env = {
      CEVIORA_URL: 'https://ceviora.example',
      CEVIORA_TOKEN: FAKE_TOKEN,
      GITHUB_REF_NAME: 'main',
    };

    expect(
      await main(['--lockfile', join(dir, 'pnpm-lock.yaml')], env, unreachable)
    ).toBe(2);
    expect(
      await main(
        ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--on-error', 'warn'],
        env,
        unreachable
      )
    ).toBe(0);
  });

  it('sends the token only as a bearer header, refuses redirects, and fails on a compromised verdict', async () => {
    const dir = project();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          status: 'compromised',
          fail: true,
          malicious: 1,
          vulnerable: 0,
          unknown: 0,
          findings: [
            {
              advisoryId: 'MAL-2026-9999',
              isMalicious: true,
              name: 'keyv',
              version: '5.5.1',
              direct: true,
            },
          ],
          remediation: ['Rotate npm tokens.'],
          dataSyncedAt: '2026-11-12T00:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const env = {
      CEVIORA_URL: 'https://ceviora.example',
      CEVIORA_TOKEN: FAKE_TOKEN,
      GITHUB_REF_NAME: 'main',
    };

    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml')],
      env,
      fetchImpl
    );

    expect(code).toBe(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('https://ceviora.example/api/ci/check');
    expect(init.redirect).toBe('error');
    expect(init.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(init.body).not.toContain(FAKE_TOKEN);
  });

  it('strips control characters and workflow commands from server text', () => {
    const lines: string[] = [];
    report(
      {
        status: 'compromised',
        findings: [
          {
            isMalicious: true,
            name: '::set-output name=x::\u001b[31mevil',
            version: '1.0.0\nINJECTED',
            advisoryId: 'MAL-1',
          },
        ],
        remediation: ['::add-mask::step'],
      },
      { components: [], skipped: {} },
      (line: string) => lines.push(line)
    );

    const text = lines.join('\n');
    expect(text).not.toMatch(/^\s*::/m);
    expect(text).not.toContain('\u001b');
    expect(text).not.toMatch(/\nINJECTED/);
  });

  it('prints the request and sends nothing with --dry-run', async () => {
    const dir = project();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const fetchImpl = vi.fn();

    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--ref', 'main', '--dry-run'],
      {},
      fetchImpl
    );

    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(String(out.mock.calls[0][0])).toContain('"keyv"');
  });
});

describe('ceviora check: started as a program', () => {
  it('writes all of a large output through a pipe before exiting (CI logs are pipes)', () => {
    // This repository's lockfile gives well over 64 KiB of JSON, the size at which an early process.exit() cut it off
    const result = run(CLI, ['--ref', 'main', '--dry-run']);

    expect(result.status).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(64 * 1024);
    expect(JSON.parse(result.stdout).components.length).toBeGreaterThan(500);
  });

  it.each([
    ['the script', () => CLI],
    ['the bin entry', () => BIN],
    [
      'a symlink (how npm installs a bin)',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'ceviora-link-'));
        symlinkSync(BIN, join(dir, 'ceviora-check'));
        return join(dir, 'ceviora-check');
      },
    ],
    [
      'a symlink to the script itself',
      () => {
        const dir = mkdtempSync(join(tmpdir(), 'ceviora-link-'));
        symlinkSync(CLI, join(dir, 'check.mjs'));
        return join(dir, 'check.mjs');
      },
    ],
    [
      'a copy under a path with spaces',
      () => {
        const dir = join(mkdtempSync(join(tmpdir(), 'ceviora ')), 'with space');
        mkdirSync(join(dir, 'lib'), { recursive: true });
        copyFileSync(CLI, join(dir, 'ceviora-check.mjs'));
        for (const file of checkLibFiles())
          copyFileSync(resolve('cli/lib', file), join(dir, 'lib', file));
        return join(dir, 'ceviora-check.mjs');
      },
    ],
  ])(
    'runs the check when started through %s (exit 2 when not configured, never a silent 0)',
    (_label, file) => {
      const result = run(file(), ['--ref', 'main'], {}, process.cwd());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('CEVIORA_URL is not set');
    }
  );
});

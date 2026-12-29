// @vitest-environment node
/**
 * The App reads uv.lock, poetry.lock and Cargo.lock with the CLI's parsers (ADR-0032 section 7): the same components
 * and skipped counts as `buildRequest`, the formats that are refused, and a kind that is not in the table.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '../../../cli/ceviora-check.mjs';
import { parseRaw } from '@/app/lib/github-app/lockfile-parse.mjs';
import {
  parseLockfile,
  type AppLockfileKind,
} from '@/app/lib/github-app/lockfile';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import {
  dep,
  poetryLock,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';
import { tempDir } from '../cli/temp-dirs';

const NAMES: Record<string, string> = {
  'uv-lock': 'uv.lock',
  'poetry-lock': 'poetry.lock',
  'cargo-lock': 'Cargo.lock',
};
const cargo = (v: 'v3' | 'v4') =>
  readFileSync(
    resolve(`tests/fixtures/cargo-lockfiles/${v}/Cargo.lock`),
    'utf8'
  );

/** What the CLI builds from the same lockfile in a project directory (no .npmrc, no .cargo/config anywhere). */
function cliRequest(kind: string, content: string) {
  const dir = tempDir('ghapp-kinds-');
  writeFileSync(join(dir, NAMES[kind]), content);
  const home = tempDir('ghapp-kinds-home-');
  vi.stubEnv('HOME', home);
  try {
    return buildRequest(parseArgs(['--ref', 'main'], {}), dir, {
      CARGO_HOME: home,
    });
  } finally {
    vi.unstubAllEnvs();
  }
}

const uvAny = uvLock([
  root({ dependencies: [dep('requests'), dep('rich')] }),
  reg('requests', '2.32.3', [dep('idna')]),
  reg('idna', '3.7'),
  reg('rich', '13.7.1'),
]);
const uvOtherHost = uvLock([
  root({ dependencies: [dep('onprem')] }),
  reg('onprem', '1.0.0', undefined, {
    wheelUrls: ['https://files.example.test/onprem-1.0.0-py3-none-any.whl'],
    sdistUrl: null,
  }),
]);
const uvPrivateIndexMixed = uvLock([
  root({ dependencies: [dep('a'), dep('b')] }),
  reg('a', '1.0.0'),
  reg('b', '1.0.0', undefined, {
    source: '{ registry = "https://pypi.corp.example/simple" }',
  }),
]);
const poetryAny = poetryLock([
  { name: 'requests', version: '2.32.3', groups: ['main'] },
  { name: 'pytest', version: '8.2.0', groups: ['dev'] },
  {
    name: 'internal',
    version: '1.0.0',
    groups: ['main'],
    source: ['type = "legacy"', 'url = "https://pypi.corp.example/simple"'],
  },
]);

const CASES: Array<[AppLockfileKind, string, string]> = [
  ['uv-lock', 'uv', uvAny],
  ['poetry-lock', 'poetry', poetryAny],
  ['cargo-lock', 'cargo v3', cargo('v3')],
  ['cargo-lock', 'cargo v4', cargo('v4')],
];

describe('the same components and skipped counts as the CLI', () => {
  it.each(CASES)('%s (%s)', (kind, _label, content) => {
    const cli = cliRequest(kind, content);
    const parsed = parseLockfile(kind, content);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(cli.lockfileKind).toBe(kind);
    expect(parsed.components).toEqual(cli.components);
    expect(parsed.skipped).toEqual(cli.skipped);
    expect(parsed.components.length).toBeGreaterThan(0);
    expect(
      CheckRequestSchema.safeParse({
        ref: 'main',
        lockfileKind: kind,
        components: parsed.components,
        skipped: parsed.skipped,
      }).success
    ).toBe(true);
  });

  it('a package of a private index is counted as skipped and never sent', () => {
    const parsed = parseLockfile('uv-lock', uvPrivateIndexMixed);
    if (!parsed.ok) throw new Error('unreachable');
    expect(parsed.components.map(c => c.name)).toEqual(['a']);
    expect(Object.values(parsed.skipped).reduce((a, b) => a + b, 0)).toBe(1);
    expect(JSON.stringify(parsed)).not.toContain('corp.example');
    expect(parsed.skipped).toEqual(
      cliRequest('uv-lock', uvPrivateIndexMixed).skipped
    );
  });

  it('a private index entry of poetry.lock is skipped and its name is nowhere in the result', () => {
    const parsed = parseLockfile('poetry-lock', poetryAny);
    if (!parsed.ok) throw new Error('unreachable');
    expect(JSON.stringify(parsed)).not.toContain('internal');
    expect(JSON.stringify(parsed)).not.toContain('corp.example');
  });
});

describe('formats that are refused (the CLI s judgement, as unsupported)', () => {
  it('poetry.lock lock-version 3.0', () => {
    const content = poetryLock(
      [{ name: 'requests', version: '2.32.3', groups: ['main'] }],
      '3.0'
    );
    expect(() => cliRequest('poetry-lock', content)).toThrow();
    expect(parseLockfile('poetry-lock', content)).toMatchObject({
      ok: false,
      reason: 'unsupported',
      detail: 'format',
    });
  });

  it('uv.lock with a wheel on another host (no declared mirror) is refused, as the CLI refuses it', () => {
    expect(() => cliRequest('uv-lock', uvOtherHost)).toThrow(
      /not served by the package index/
    );
    expect(parseLockfile('uv-lock', uvOtherHost)).toMatchObject({
      ok: false,
      reason: 'unsupported',
      detail: 'format',
    });
  });

  it('a Cargo.lock registry package without a checksum is refused', () => {
    const content = `version = 4\n\n[[package]]\nname = "nosum"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
    expect(() => cliRequest('cargo-lock', content)).toThrow();
    expect(parseLockfile('cargo-lock', content)).toMatchObject({
      ok: false,
      detail: 'format',
    });
  });

  it.each([1, 2, 5, 'x'])('Cargo.lock version %s', version => {
    const content = `version = ${typeof version === 'number' ? version : '"x"'}\n\n[[package]]\nname = "a"\nversion = "1.0.0"\n`;
    expect(parseLockfile('cargo-lock', content)).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('uv.lock of a version that is not 1, and text that is not TOML', () => {
    expect(
      parseLockfile('uv-lock', 'version = 2\n\n[[package]]\nname = "a"\n')
    ).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(parseLockfile('uv-lock', '{ not toml')).toMatchObject({
      ok: false,
      reason: 'unsupported',
    });
    expect(parseLockfile('cargo-lock', '\u0000\u0000')).toMatchObject({
      ok: false,
    });
  });

  it('a Cargo.lock source that only looks like crates.io is skipped, never sent', () => {
    const sum = 'a'.repeat(64);
    const entry = (name: string, source: string, checksum: string | null) =>
      `[[package]]\nname = "${name}"\nversion = "1.0.0"\n${source ? `source = "${source}"\n` : ''}${checksum ? `checksum = "${checksum}"\n` : ''}`;
    const content = `version = 4\n\n${[
      entry(
        'real',
        'registry+https://github.com/rust-lang/crates.io-index',
        sum
      ),
      entry(
        'lookalike',
        'registry+https://github.com/rust-lang/crates.io-index.evil.test',
        sum
      ),
      entry(
        'sparse-lookalike',
        'sparse+https://index.crates.io.evil.test/',
        sum
      ),
      entry('gitdep', 'git+https://example.test/x#abc', null),
      entry('workspace', '', null),
    ].join('\n')}`;
    const parsed = parseLockfile('cargo-lock', content);
    if (!parsed.ok) throw new Error('unreachable');
    expect(parsed.components.map(c => c.name)).toEqual(['real']);
    expect(JSON.stringify(parsed)).not.toMatch(/lookalike|gitdep|workspace/);
    const cli = cliRequest('cargo-lock', content);
    expect(parsed.components).toEqual(cli.components);
    expect(parsed.skipped).toEqual(cli.skipped);
  });

  it('every package private: nothing to check but something skipped is unsupported (nothing-checkable)', () => {
    const content = uvLock([
      root({ dependencies: [dep('a')] }),
      reg('a', '1.0.0', undefined, {
        source: '{ registry = "https://pypi.corp.example/simple" }',
      }),
    ]);
    expect(parseLockfile('uv-lock', content)).toMatchObject({
      ok: false,
      reason: 'unsupported',
      detail: 'nothing-checkable',
    });
    expect(() => cliRequest('uv-lock', content)).toThrow(
      /no package of the lockfile can be checked/
    );
  });
});

describe('parseRaw is a table of kinds', () => {
  it.each([
    'bun-lock',
    'go-sum',
    '',
    'PNPM-LOCK',
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
  ])(
    'a kind that is not in it (%j) is not read, and nothing is thrown',
    kind => {
      expect(parseRaw(kind, 'anything')).toEqual({ ok: false });
    }
  );

  it('a kind that is not a string is not read', () => {
    for (const kind of [undefined, null, 1, {}, ['uv-lock']])
      expect(parseRaw(kind, 'x')).toEqual({ ok: false });
  });

  it('a kind of the table with content the parser does not understand is { ok: false }', () => {
    for (const kind of [
      'pnpm-lock',
      'package-lock',
      'uv-lock',
      'poetry-lock',
      'cargo-lock',
    ])
      expect(parseRaw(kind, '\u0000not a lockfile')).toEqual({ ok: false });
  });

  it('the in-process wrapper says unsupported for a kind it does not know', () => {
    expect(
      parseLockfile('bun-lock' as unknown as AppLockfileKind, 'x')
    ).toMatchObject({ ok: false, reason: 'unsupported' });
  });
});

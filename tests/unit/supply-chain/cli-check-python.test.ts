import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildRequest, main, parseArgs } from '../../../cli/ceviora-check.mjs';
import { parsePoetryLock, pypiName } from '../../../cli/lib/lockfile.mjs';
import {
  CheckRequestSchema,
  ComponentSchema,
} from '@/app/lib/supply-chain/contract';
import {
  PEP508_NAME,
  normalizePypiName,
} from '@/app/lib/supply-chain/ecosystems/pep503';
import {
  PYPI_INDEX,
  dep,
  poetryLock,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';
import { checkLibFiles } from './cli-check-closure';

const NPM_LOCK = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      keyv:\n        specifier: ^5.5.0\n        version: 5.5.1\n\npackages:\n\n  keyv@5.5.1:\n    resolution: {integrity: sha512-x}\n`;
const UV = uvLock([
  reg('anyio', '4.0.0', [dep('idna')]),
  reg('idna', '3.7'),
  reg('pytest', '8.0.0'),
  root({ dependencies: [dep('anyio')], dev: { dev: [dep('pytest')] } }),
]);
const POETRY = poetryLock([
  { name: 'certifi', version: '2024.2.2', groups: ['main'] },
  { name: 'pytest', version: '8.0.0', groups: ['dev'] },
]);

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'ceviora-py-'));
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content);
  return dir;
}
const build = (
  dir: string,
  args: string[] = [],
  warn: (line: string) => void = () => {}
) => buildRequest(parseArgs(['--ref', 'main', ...args], {}), dir, {}, warn);

describe('ceviora check: Python lockfiles', () => {
  it('sends the PyPI components of a uv.lock, which the server schema accepts', () => {
    const body = build(project({ 'uv.lock': UV }));

    expect(CheckRequestSchema.safeParse(body).success).toBe(true);
    expect(body.lockfileKind).toBe('uv-lock');
    expect(body.components).toEqual([
      {
        ecosystem: 'pypi',
        name: 'anyio',
        version: '4.0.0',
        direct: true,
        dev: false,
      },
      {
        ecosystem: 'pypi',
        name: 'idna',
        version: '3.7',
        direct: false,
        dev: false,
      },
      {
        ecosystem: 'pypi',
        name: 'pytest',
        version: '8.0.0',
        direct: true,
        dev: true,
      },
    ]);
  });

  it('sends the PyPI components of a poetry.lock, none of them direct', () => {
    const body = build(project({ 'poetry.lock': POETRY }));

    expect(CheckRequestSchema.safeParse(body).success).toBe(true);
    expect(body.lockfileKind).toBe('poetry-lock');
    expect(body.components).toEqual([
      {
        ecosystem: 'pypi',
        name: 'certifi',
        version: '2024.2.2',
        direct: false,
        dev: false,
      },
      {
        ecosystem: 'pypi',
        name: 'pytest',
        version: '8.0.0',
        direct: false,
        dev: true,
      },
    ]);
  });

  it('chooses the kind from the file name given to --lockfile, in any directory', () => {
    const dir = project({});
    mkdirSync(join(dir, 'svc'));
    writeFileSync(join(dir, 'svc', 'uv.lock'), UV);
    writeFileSync(join(dir, 'svc', 'poetry.lock'), POETRY);

    expect(
      build(dir, ['--lockfile', join(dir, 'svc', 'uv.lock')]).lockfileKind
    ).toBe('uv-lock');
    expect(
      build(dir, ['--lockfile', join(dir, 'svc', 'poetry.lock')]).lockfileKind
    ).toBe('poetry-lock');
  });

  it('never sends a private index or its URL', () => {
    const text = uvLock([
      reg('internal', '1.0', undefined, {
        source:
          '{ registry = "https://user:hunter2@pypi.corp.example/simple" }',
      }),
      reg('anyio', '4.0.0'),
      root({ dependencies: [dep('internal'), dep('anyio')] }),
    ]);
    const body = build(project({ 'uv.lock': text }));

    expect(body.components.map((c: { name: string }) => c.name)).toEqual([
      'anyio',
    ]);
    expect(body.skipped.privateRegistry).toBe(1);
    const sent = JSON.stringify(body);
    expect(sent).not.toMatch(/hunter2|corp\.example|internal/);
  });

  it('sends the packages of an index declared with --index-mirror', () => {
    const text = uvLock([
      reg('internal', '1.0', undefined, {
        source: '{ registry = "https://pypi.corp.example/simple/" }',
        sdistUrl: 'https://pypi.corp.example/files/internal-1.0.tar.gz',
        wheelUrls: [],
      }),
      root({ dependencies: [dep('internal')] }),
    ]);
    const dir = project({ 'uv.lock': text });

    expect(() => build(dir)).toThrow(
      /no package of the lockfile can be checked/
    );
    expect(
      build(dir, ['--index-mirror', 'https://pypi.corp.example/simple'])
        .components
    ).toHaveLength(1);
  });

  it('fails when nothing can be checked (a check of nothing is not clean), for both tools', () => {
    const privateOnly = uvLock([
      reg('internal', '1.0', undefined, {
        source: '{ registry = "https://pypi.corp.example/simple" }',
      }),
      root({ dependencies: [dep('internal')] }),
    ]);
    expect(() => build(project({ 'uv.lock': privateOnly }))).toThrow(
      /no package of the lockfile can be checked \(not checked: privateRegistry 1\)/
    );
    expect(() =>
      build(
        project({
          'poetry.lock': poetryLock([
            {
              name: 'a',
              version: '1',
              source: ['type = "git"', 'url = "https://x.example/r"'],
            },
          ]),
        })
      )
    ).toThrow(/no package of the lockfile can be checked/);
  });

  it('turns a lockfile it cannot read into an error that is not a request', () => {
    expect(() => build(project({ 'uv.lock': 'not toml' }))).toThrow(
      /uv\.lock is not TOML/
    );
    expect(() => build(project({ 'poetry.lock': 'version = 1' }))).toThrow(
      /unsupported lock-version/
    );
  });
});

describe('ceviora check: an option for the other ecosystem is an error', () => {
  it.each([
    [
      'uv.lock',
      UV,
      ['--registry-mirror', 'https://npm.corp.example/'],
      /--registry-mirror/,
    ],
    ['uv.lock', UV, ['--exclude-scope', '@corp'], /--exclude-scope/],
    [
      'poetry.lock',
      POETRY,
      ['--registry-mirror', 'https://npm.corp.example/'],
      /--registry-mirror/,
    ],
    ['poetry.lock', POETRY, ['--exclude-scope', '@corp'], /--exclude-scope/],
    [
      'pnpm-lock.yaml',
      NPM_LOCK,
      ['--index-mirror', 'https://pypi.corp.example/simple'],
      /--index-mirror/,
    ],
  ])('%s with %j', (file, content, args, message) => {
    expect(() => build(project({ [file]: content }), args)).toThrow(message);
  });

  it('refuses --index-mirror for a package-lock.json too', () => {
    expect(() =>
      build(project({ 'package-lock.json': '{}' }), [
        '--index-mirror',
        'https://pypi.corp.example/simple',
      ])
    ).toThrow(/--index-mirror/);
  });

  it('refuses an --index-mirror that is not a URL, without quoting it', () => {
    let message = '';
    try {
      build(project({ 'uv.lock': UV }), [
        '--index-mirror',
        'https://user:SECRETPASS@x.example/simple',
      ]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/--index-mirror must be an http\(s\) URL/);
    expect(message).not.toContain('SECRETPASS');
  });

  it('reads --index-mirror as many times as it is given', () => {
    expect(
      parseArgs(
        [
          '--index-mirror',
          'https://a.example/simple',
          '--index-mirror',
          'https://b.example/simple',
        ],
        {}
      ).indexMirrors
    ).toEqual(['https://a.example/simple', 'https://b.example/simple']);
    expect(parseArgs([], {}).indexMirrors).toEqual([]);
    expect(() => parseArgs(['--index-mirror'], {})).toThrow(/needs a value/);
  });
});

describe('ceviora check: .npmrc is for npm only', () => {
  it('does not open .npmrc for a Python lockfile (a directory by that name would make a read fail)', () => {
    const dir = project({ 'uv.lock': UV });
    mkdirSync(join(dir, '.npmrc'));
    expect(build(dir).components).toHaveLength(3);

    const poetry = project({ 'poetry.lock': POETRY });
    mkdirSync(join(poetry, '.npmrc'));
    expect(build(poetry).components).toHaveLength(2);

    const npm = project({ 'pnpm-lock.yaml': NPM_LOCK });
    mkdirSync(join(npm, '.npmrc'));
    expect(() => build(npm)).toThrow(); // the control: npm does read it
  });

  it('does not let a private default registry or a token in .npmrc change a Python request', () => {
    const dir = project({
      'uv.lock': UV,
      '.npmrc':
        'registry=https://npm.corp.example/\n//npm.corp.example/:_authToken=secret-value\n',
    });
    const body = build(dir);
    expect(body.components).toHaveLength(3);
    expect(JSON.stringify(body)).not.toMatch(/secret-value|corp\.example/);
  });
});

describe('ceviora check: which lockfile is found', () => {
  it.each([
    [{ 'uv.lock': UV }, 'uv-lock'],
    [{ 'poetry.lock': POETRY }, 'poetry-lock'],
    [{ 'uv.lock': UV, 'poetry.lock': POETRY }, 'uv-lock'],
    [{ 'package-lock.json': '{"packages":{}}', 'uv.lock': UV }, 'package-lock'],
    [
      {
        'pnpm-lock.yaml': NPM_LOCK,
        'package-lock.json': '{}',
        'poetry.lock': POETRY,
      },
      'pnpm-lock',
    ],
  ])('finds %j: %s', (files, kind) => {
    expect(build(project(files)).lockfileKind).toBe(kind);
  });

  it('says on stderr which lockfile it did not check, when there is a Python one beside an npm one', () => {
    const warn = vi.fn();
    build(
      project({
        'pnpm-lock.yaml': NPM_LOCK,
        'uv.lock': UV,
        'poetry.lock': POETRY,
      }),
      [],
      warn
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      'ceviora: checking pnpm-lock.yaml only; not checked: uv.lock, poetry.lock (pass --lockfile to choose)'
    );
  });

  it('says so when two Python lockfiles are there, and says nothing when --lockfile chose', () => {
    const warn = vi.fn();
    const dir = project({ 'uv.lock': UV, 'poetry.lock': POETRY });
    build(dir, [], warn);
    expect(warn.mock.calls[0][0]).toMatch(
      /checking uv\.lock only; not checked: poetry\.lock/
    );

    warn.mockClear();
    build(dir, ['--lockfile', join(dir, 'poetry.lock')], warn);
    expect(warn).not.toHaveBeenCalled();
  });

  it('says nothing for one lockfile, nor for the two npm lockfiles (as before)', () => {
    const warn = vi.fn();
    build(project({ 'uv.lock': UV }), [], warn);
    build(
      project({ 'pnpm-lock.yaml': NPM_LOCK, 'package-lock.json': '{}' }),
      [],
      warn
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the error for a directory with no lockfile', () => {
    expect(() => build(project({}))).toThrow(/no lockfile found/);
  });

  it('writes the line on the real stderr, and the request alone on stdout', () => {
    const dir = project({ 'pnpm-lock.yaml': NPM_LOCK, 'uv.lock': UV });
    const result = spawnSync(
      process.execPath,
      [resolve('cli/ceviora-check.mjs'), '--ref', 'main', '--dry-run'],
      {
        encoding: 'utf8',
        cwd: dir,
        env: { PATH: process.env.PATH ?? '', HOME: tmpdir() },
      }
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('not checked: uv.lock');
    expect(JSON.parse(result.stdout).lockfileKind).toBe('pnpm-lock');
  });
});

describe('ceviora check: Python through main()', () => {
  it('posts a uv-lock request with PyPI components', async () => {
    const dir = project({ 'uv.lock': UV });
    const fetchImpl = vi.fn(async (_url: string, init: { body: string }) => {
      void init;
      return new Response(
        JSON.stringify({
          status: 'clean',
          fail: false,
          findings: [],
          dataSyncedAt: null,
        }),
        { status: 200 }
      );
    });
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const code = await main(
      ['--lockfile', join(dir, 'uv.lock'), '--ref', 'main'],
      { CEVIORA_URL: 'https://ceviora.example', CEVIORA_TOKEN: 'cvr_test_x' },
      fetchImpl as unknown as typeof fetch
    );
    stdout.mockRestore();

    expect(code).toBe(0);
    const sent = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(sent.lockfileKind).toBe('uv-lock');
    expect(
      sent.components.every(
        (c: { ecosystem: string }) => c.ecosystem === 'pypi'
      )
    ).toBe(true);
    expect(CheckRequestSchema.safeParse(sent).success).toBe(true);
  });

  it('exits 2, sending nothing, for a lockfile it cannot read', async () => {
    const dir = project({ 'poetry.lock': 'nope' });
    const fetchImpl = vi.fn();
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const code = await main(
      ['--lockfile', join(dir, 'poetry.lock'), '--ref', 'main'],
      { CEVIORA_URL: 'https://ceviora.example', CEVIORA_TOKEN: 'cvr_test_x' },
      fetchImpl as unknown as typeof fetch
    );
    stderr.mockRestore();

    expect(code).toBe(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('ceviora check: Python and the rest of the package', () => {
  it('runs from a copy of the files the check imports, reading a uv.lock', () => {
    const copy = join(mkdtempSync(join(tmpdir(), 'ceviora-copy-')), 'dir');
    mkdirSync(join(copy, 'lib'), { recursive: true });
    copyFileSync(
      resolve('cli/ceviora-check.mjs'),
      join(copy, 'ceviora-check.mjs')
    );
    for (const file of checkLibFiles())
      copyFileSync(resolve('cli/lib', file), join(copy, 'lib', file));
    const dir = project({ 'uv.lock': UV });

    const result = spawnSync(
      process.execPath,
      [join(copy, 'ceviora-check.mjs'), '--ref', 'main', '--dry-run'],
      {
        encoding: 'utf8',
        cwd: dir,
        env: { PATH: process.env.PATH ?? '', HOME: tmpdir() },
      }
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).components).toHaveLength(3);
  });

  it('keeps the name rules equal to the server (PEP 508 shape, then PEP 503)', () => {
    const names = [
      'requests',
      'Requests',
      'Foo_Bar..baz',
      'a',
      'a-',
      '-a',
      'a.b',
      'a__b',
      'zope.interface',
      'Keras',
      'fİo',
      'café',
      '',
      ' ',
      'a b',
      'a'.repeat(512),
      'a'.repeat(513),
      '1',
      '1-2',
      'a\nb',
      'a_',
      '_a',
      'A.B-C_D',
    ];
    for (const name of names)
      expect(pypiName(name), JSON.stringify(name)).toBe(
        name.length <= 512 && PEP508_NAME.test(name)
          ? normalizePypiName(name)
          : null
      );
    expect(PYPI_INDEX).toBe('https://pypi.org/simple');
  });
});

describe('ceviora check: the messages', () => {
  const privateOnly = uvLock([
    reg('internal', '1.0', undefined, {
      source: '{ registry = "https://pypi.corp.example/simple" }',
    }),
    root({ dependencies: [dep('internal')] }),
  ]);

  it('points at --index-mirror when only a private index kept everything from being checked', () => {
    expect(() => build(project({ 'uv.lock': privateOnly }))).toThrow(
      /no package of the lockfile can be checked \(not checked: privateRegistry 1\); .*--index-mirror/
    );
    expect(() => build(project({ 'uv.lock': privateOnly }))).toThrow(
      /--index-mirror \(the names of its packages are then sent\)/
    );
    expect(() =>
      build(
        project({
          'poetry.lock': poetryLock([
            {
              name: 'a',
              version: '1',
              source: [
                'type = "legacy"',
                'url = "https://pypi.corp.example/simple"',
              ],
            },
          ]),
        })
      )
    ).toThrow(/--index-mirror/);
  });

  it('does not point at it when the reason is another one', () => {
    let message = '';
    try {
      build(
        project({
          'poetry.lock': poetryLock([
            {
              name: 'a',
              version: '1',
              source: ['type = "git"', 'url = "https://x.example/r"'],
            },
          ]),
        })
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/no package of the lockfile can be checked/);
    expect(message).not.toContain('--index-mirror');
  });

  it('writes the note about the lockfile that was not checked on stderr by default', () => {
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let calls: unknown[][] = [];
    try {
      buildRequest(
        parseArgs(['--ref', 'main'], {}),
        project({ 'pnpm-lock.yaml': NPM_LOCK, 'uv.lock': UV })
      );
    } finally {
      calls = [...write.mock.calls];
      write.mockRestore();
    }
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toBe(
      'ceviora: checking pnpm-lock.yaml only; not checked: uv.lock (pass --lockfile to choose)\n'
    );
  });
});

describe("ceviora check: the version shape is the contract's", () => {
  const versions = [
    '1.0',
    '1!2.0',
    '1.0+cu118',
    '1.0.post1',
    '1_0',
    '1-0',
    '1.0 ',
    ' 1.0',
    '1/0',
    '1"0',
    '',
    '1.0\n',
    '1'.repeat(256),
    '1'.repeat(257),
    '1.\u0660',
    'v1.0',
  ];
  it.each(versions)('treats %j as the server does', version => {
    const sent =
      (
        parsePoetryLock(poetryLock([{ name: 'foo', version }])) as {
          components: unknown[];
        }
      ).components.length === 1;
    const accepted = ComponentSchema.safeParse({
      ecosystem: 'pypi',
      name: 'foo',
      version,
      direct: false,
      dev: false,
    }).success;
    expect(sent).toBe(accepted);
  });
});

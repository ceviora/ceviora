import { describe, expect, it } from 'vitest';
import {
  LockfileError,
  normalizeIndexUrl,
  parseUvLock,
} from '../../../cli/lib/lockfile.mjs';
import {
  PYPI_INDEX,
  PYTHONHOSTED,
  dep,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

type Component = {
  ecosystem: string;
  name: string;
  version: string;
  direct: boolean;
  dev: boolean;
};
const parse = (text: string, options = {}) =>
  parseUvLock(text, options) as {
    components: Component[];
    skipped: Record<string, number>;
  };
const flags = (text: string) =>
  Object.fromEntries(
    parse(text).components.map(c => [
      `${c.name}@${c.version}`,
      `${c.direct ? 'direct' : 'transitive'}/${c.dev ? 'dev' : 'prod'}`,
    ])
  );
const rejects = (text: string, options = {}) =>
  expect(() => parseUvLock(text, options)).toThrow(LockfileError);

// A uv.lock that uv 0.13.7 wrote: a workspace member, and a group that names a package the lock leaves out
// (its marker does not hold), and one that is a local directory
const UV_WORKSPACE_LOCK =
  [
    'version = 1',
    'revision = 5',
    'requires-python = ">=3.9"',
    '',
    '[manifest]',
    'members = [',
    '    "member-a",',
    ']',
    '',
    '[manifest.dependency-groups]',
    'dev = [',
    '    { name = "lib-x", marker = "python_full_version < \'3\'", directory = "lib-x" },',
    '    { name = "lib-y", directory = "lib-y" },',
    ']',
    '',
    '[[package]]',
    'name = "lib-y"',
    'version = "0.1.0"',
    'source = { directory = "lib-y" }',
    '',
    '[[package]]',
    'name = "member-a"',
    'version = "0.1.0"',
    'source = { virtual = "member-a" }',
  ].join('\n') + '\n';

describe('uv.lock: what is read', () => {
  it('reads the packages of the PyPI registry with their direct and dev flags', () => {
    const text = uvLock([
      reg('anyio', '4.0.0', [dep('idna')]),
      reg('idna', '3.7'),
      reg('pytest', '8.0.0', [dep('iniconfig')]),
      reg('iniconfig', '2.0.0'),
      reg('shared', '1.0'),
      reg('extra-lib', '2.0'),
      reg('only-dev', '1.0', [dep('shared')]),
      root({
        dependencies: [dep('anyio'), dep('shared')],
        optional: { extras: [dep('extra-lib')] },
        dev: { dev: [dep('pytest'), dep('only-dev')] },
      }),
    ]);
    const result = parse(text);

    expect(result.skipped).toEqual({
      git: 0,
      tarball: 0,
      local: 0,
      privateRegistry: 0,
      excludedScope: 0,
      invalid: 0,
    });
    expect(flags(text)).toEqual({
      'anyio@4.0.0': 'direct/prod',
      'idna@3.7': 'transitive/prod',
      'shared@1.0': 'direct/prod', // reached from the dev group as well: still production
      'extra-lib@2.0': 'direct/prod', // an extra of the root is production
      'pytest@8.0.0': 'direct/dev',
      'iniconfig@2.0.0': 'transitive/dev',
      'only-dev@1.0': 'direct/dev',
    });
    expect(result.components.every(c => c.ecosystem === 'pypi')).toBe(true);
    // sorted by name, then version
    expect(result.components.map(c => c.name)).toEqual(
      [...result.components.map(c => c.name)].sort()
    );
  });

  it('follows the optional dependencies of a package that is not the root', () => {
    const text = uvLock([
      reg('a', '1', [], { optional: { speed: [dep('b')] } }),
      reg('b', '1'),
      root({ dependencies: [dep('a')] }),
    ]);
    expect(flags(text)).toEqual({
      'a@1': 'direct/prod',
      'b@1': 'transitive/prod',
    });
  });

  it('treats a package that nothing reaches as not production', () => {
    expect(flags(uvLock([reg('orphan', '1'), root()]))['orphan@1']).toBe(
      'transitive/dev'
    );
  });

  it('reports one name and version once when the lockfile lists it twice', () => {
    const text = uvLock([
      reg('dup', '1.0'),
      reg('dup', '1.0', [], { sdistUrl: null }),
      root({ dev: { dev: [dep('dup')] } }),
    ]);
    expect(parse(text).components).toHaveLength(1);
  });

  it('uses the workspace members as the roots, and does not count them as local packages', () => {
    const text = uvLock(
      [
        reg('lib', '1.0'),
        reg('other', '2.0'),
        root({ dependencies: [dep('member-b')] }),
        {
          name: 'member-b',
          version: '0.2',
          source: '{ editable = "packages/b" }',
          dependencies: [dep('lib')],
        },
        {
          name: 'member-c',
          version: '0.3',
          source: '{ virtual = "packages/c" }',
          dependencies: [dep('other')],
        },
        {
          name: 'vendored',
          version: '1',
          source: '{ directory = "vendor/v" }',
        },
      ],
      {
        manifest:
          '[manifest]\nmembers = [\n    "app",\n    "member-b",\n    "member-c",\n]',
      }
    );
    const result = parse(text);

    expect(result.skipped.local).toBe(1); // the directory package only
    expect(flags(text)).toEqual({
      'lib@1.0': 'direct/prod',
      'other@2.0': 'direct/prod',
    });
  });

  it.each([
    ['no root', [reg('a', '1')]],
    [
      'two roots',
      [root(), { name: 'second', version: '1', source: '{ editable = "." }' }],
    ],
  ])('refuses %s', (_what, packages) => {
    rejects(uvLock(packages));
  });

  it('refuses a workspace member that has no package entry', () => {
    rejects(
      uvLock([root(), reg('a', '1')], {
        manifest: '[manifest]\nmembers = [ "app", "ghost" ]',
      })
    );
  });

  it('does not take a registry package for a workspace member of another name', () => {
    // the manifest names `a`, which is a registry package: it is a root, but is still sent as a package
    const text = uvLock([reg('a', '1')], {
      manifest: '[manifest]\nmembers = [ "a" ]',
    });
    expect(parse(text).components.map(c => c.name)).toEqual(['a']);
  });
});

describe('uv.lock: the lockfile version', () => {
  const body = [reg('a', '1'), root({ dependencies: [dep('a')] })];
  it.each([
    ['version = 2', 'version = 2\nrevision = 5\n'],
    ['no version', 'revision = 5\n'],
    ['a version that is a string', 'version = "1"\n'],
    ['version 0', 'version = 0\n'],
  ])('refuses %s', (_what, head) => {
    rejects(uvLock(body, { head }));
  });

  it.each([
    ['without revision', 'version = 1\n'],
    ['revision 99', 'version = 1\nrevision = 99\n'],
  ])('reads version = 1 %s', (_what, head) => {
    expect(parse(uvLock(body, { head })).components).toHaveLength(1);
  });
});

describe('uv.lock: the registry decides what is sent', () => {
  const withRegistry = (registry: string, files = true) =>
    uvLock([
      reg('lib', '1.0', undefined, {
        source: `{ registry = ${JSON.stringify(registry)} }`,
        ...(files ? {} : {}),
      }),
      root({ dependencies: [dep('lib')] }),
    ]);

  it.each([
    [PYPI_INDEX],
    [`${PYPI_INDEX}/`],
    ['https://pypi.org:443/simple'],
    ['https://PyPI.ORG/simple/'],
  ])('sends the packages of %s', registry => {
    expect(parse(withRegistry(registry)).components).toHaveLength(1);
  });

  it.each([
    ['http://pypi.org/simple'],
    ['https://pypi.org.evil.example/simple'],
    ['https://test.pypi.org/simple'],
    ['https://pypi.org/simple/extra'],
    ['https://pypi.org/simple?x=1'],
    ['https://user:hunter2@pypi.org/simple'],
    ['https://tok@pypi.org/simple'],
    ['https://corp.example/simple'],
  ])('counts the packages of %s as private and never sends them', registry => {
    const result = parse(withRegistry(registry));
    expect(result.components).toEqual([]);
    expect(result.skipped.privateRegistry).toBe(1);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('sends the packages of a declared mirror, whose files may be on the mirror', () => {
    const files = {
      sdistUrl: 'https://nexus.corp.example/files/lib-1.0.tar.gz',
      wheelUrls: [`${PYTHONHOSTED}/packages/x/lib-1.0-py3-none-any.whl`],
    };
    const text = uvLock([
      reg('lib', '1.0', undefined, {
        source: '{ registry = "https://nexus.corp.example/simple/" }',
        ...files,
      }),
      root({ dependencies: [dep('lib')] }),
    ]);

    expect(parse(text).components).toEqual([]);
    expect(
      parse(text, { indexMirrors: ['https://nexus.corp.example/simple'] })
        .components
    ).toHaveLength(1);
  });

  it('does not let the files of a mirror serve a package of the public index', () => {
    const text = uvLock([
      reg('lib', '1.0', undefined, {
        sdistUrl: 'https://nexus.corp.example/files/lib-1.0.tar.gz',
      }),
      root({ dependencies: [dep('lib')] }),
    ]);
    rejects(text, { indexMirrors: ['https://nexus.corp.example/simple'] });
  });

  it('refuses a mirror that is not an http(s) URL without credentials', () => {
    const text = withRegistry(PYPI_INDEX);
    for (const mirror of [
      'ftp://x.example/simple',
      'nonsense',
      'https://u:p@x.example/simple',
      'https://tok@x.example/simple',
      'https://x.example/simple?a=1',
    ])
      rejects(text, { indexMirrors: [mirror] });
  });

  it('counts the other kinds of source and sends none of them', () => {
    const text = uvLock([
      {
        name: 'g',
        version: '1',
        source: '{ git = "https://github.com/o/r?rev=abc#0123" }',
      },
      {
        name: 't',
        version: '1',
        source: '{ url = "https://x.example/t-1.tar.gz" }',
      },
      { name: 'p', version: '1', source: '{ path = "../p" }' },
      { name: 'd', version: '1', source: '{ directory = "../d" }' },
      { name: 'e', version: '1', source: '{ editable = "../e" }' },
      { name: 'v', version: '1', source: '{ virtual = "../v" }' },
      { name: 'r', version: '1', source: '{ registry = "../index" }' },
      root({ dependencies: [dep('g'), dep('t')] }),
    ]);
    const result = parse(text);
    expect(result.components).toEqual([]);
    expect(result.skipped).toMatchObject({
      git: 1,
      tarball: 1,
      local: 5,
      privateRegistry: 0,
    });
  });

  it.each([
    [
      'two kinds',
      '{ registry = "https://pypi.org/simple", git = "https://x.example/r" }',
    ],
    ['no kind', '{}'],
    ['an unknown kind', '{ s3 = "bucket" }'],
    ['a kind that is not a string', '{ registry = 1 }'],
    ['a source that is not a table', '"registry"'],
  ])('refuses a source with %s', (_what, source) => {
    rejects(uvLock([{ name: 'a', version: '1', source }, root()]));
  });

  it('refuses a package without a source', () => {
    rejects(
      `version = 1\n\n[[package]]\nname = "a"\nversion = "1"\n\n${uvLock([root()]).split('\n\n').pop()}`
    );
  });
});

describe('uv.lock: a registry package must be the files it names', () => {
  const one = (more: Parameters<typeof reg>[3]) =>
    uvLock([
      reg('foo', '1.0', undefined, more),
      root({ dependencies: [dep('foo')] }),
    ]);
  const FILES = `${PYTHONHOSTED}/packages/aa/bb`;

  it('accepts the file names tools write: wheels, sdists, other spellings of the name', () => {
    for (const [name, sdist, wheel] of [
      ['foo', 'foo-1.0.tar.gz', 'foo-1.0-py3-none-any.whl'],
      ['foo-bar', 'foo_bar-1.0.tar.gz', 'foo_bar-1.0-py3-none-any.whl'],
      ['foo-bar', 'foo-bar-1.0.tar.gz', 'Foo.Bar-1.0-py3-none-any.whl'],
      [
        'foo-bar',
        'FOO__BAR-1.0.zip',
        'foo-bar-1.0.0-cp312-cp312-win_amd64.whl',
      ],
    ])
      expect(
        parse(
          uvLock([
            reg(name, '1.0', undefined, {
              sdistUrl: `${FILES}/${sdist}`,
              wheelUrls: [`${FILES}/${wheel}`],
            }),
            root({ dependencies: [dep(name)] }),
          ])
        ).components
      ).toHaveLength(1);
  });

  it('accepts a package with no files at all', () => {
    expect(
      parse(one({ sdistUrl: null, wheelUrls: [] })).components
    ).toHaveLength(1);
  });

  it.each([
    [
      'a wheel on another host',
      {
        wheelUrls: [
          'https://files.pythonhosted.org.evil.example/p/foo-1.0-py3-none-any.whl',
        ],
      },
    ],
    [
      'an sdist on another host',
      { sdistUrl: 'https://evil.example/foo-1.0.tar.gz' },
    ],
    [
      'a wheel over http',
      {
        wheelUrls: ['http://files.pythonhosted.org/p/foo-1.0-py3-none-any.whl'],
      },
    ],
    [
      'a file userinfo trick',
      {
        sdistUrl: 'https://files.pythonhosted.org@evil.example/foo-1.0.tar.gz',
      },
    ],
    [
      'a wheel of another package',
      { wheelUrls: [`${FILES}/bar-1.0-py3-none-any.whl`] },
    ],
    [
      'an sdist of another package',
      { sdistUrl: `${FILES}/requests-2.0.tar.gz` },
    ],
    [
      'a name that only starts the same (foo / foo-bar)',
      { sdistUrl: `${FILES}/foo-bar-1.0.tar.gz` },
    ],
    ['a file name without a version', { sdistUrl: `${FILES}/foo.tar.gz` }],
    [
      'a file name with a longer name',
      { sdistUrl: `${FILES}/foox-1.0.tar.gz` },
    ],
    ['a file whose name is not ASCII', { sdistUrl: `${FILES}/Koo-1.0.tar.gz` }],
    ['a file URL that is not a URL', { sdistUrl: 'not a url' }],
    [
      'a file URL with a broken escape',
      { sdistUrl: `${FILES}/foo%E0%A4%A-1.0.tar.gz` },
    ],
  ])('refuses %s', (_what, more) => {
    rejects(one(more));
  });

  it('refuses an sdist or a wheel entry that has no URL, and wheels that are not a list', () => {
    const base = uvLock([
      reg('foo', '1.0'),
      root({ dependencies: [dep('foo')] }),
    ]);
    rejects(base.replace(/sdist = \{ url = "[^"]*"/, 'sdist = { path = "x"'));
    rejects(base.replace(/wheels = \[[^\]]*\]/s, 'wheels = "x"'));
    rejects(base.replace(/wheels = \[[^\]]*\]/s, 'wheels = [ "x" ]'));
  });

  it('does not check the files of a package that is not sent', () => {
    const text = uvLock([
      reg('foo', '1.0', undefined, {
        source: '{ registry = "https://corp.example/simple" }',
        sdistUrl: 'https://corp.example/other-1.0.tar.gz',
      }),
      root(),
    ]);
    expect(parse(text).skipped.privateRegistry).toBe(1);
  });
});

describe('uv.lock: names and versions', () => {
  const sent = (name: string, version: string) =>
    parse(
      uvLock([
        reg(name, version, undefined, { sdistUrl: null, wheelUrls: [] }),
        root(),
      ])
    );

  it('normalizes the name (PEP 503) and sends the version as written', () => {
    expect(sent('Foo_Bar..baz', '1!2.0.post1+Local_1').components).toEqual([
      {
        ecosystem: 'pypi',
        name: 'foo-bar-baz',
        version: '1!2.0.post1+Local_1',
        direct: false,
        dev: true,
      },
    ]);
  });

  it.each([
    ['the Kelvin sign (it lower-cases to an ASCII k)', 'Keras'],
    ['a dotted capital I (U+0130)', 'fİo'],
    ['a name that starts with a dash', '-foo'],
    ['a name that ends with a dot', 'foo.'],
    ['an empty name', ''],
    ['a name with a space', 'foo bar'],
    ['a name of 513 characters', 'a'.repeat(513)],
    ['a name with a newline', 'foo\nbar'],
  ])('does not send %s (it is counted as invalid)', (_what, name) => {
    const result = sent(name, '1.0');
    expect(result.components).toEqual([]);
    expect(result.skipped.invalid).toBe(1);
  });

  it('sends a name of 512 characters', () => {
    expect(sent('a'.repeat(512), '1.0').components).toHaveLength(1);
  });

  it.each([
    ['a space', '1.0 '],
    ['a slash', '1/0'],
    ['a quote', '1"0'],
    ['an empty version', ''],
    ['257 characters', '1'.repeat(257)],
    ['a non-ASCII digit', '1.٠'],
  ])('does not send a version with %s', (_what, version) => {
    const result = sent('foo', version);
    expect(result.components).toEqual([]);
    expect(result.skipped.invalid).toBe(1);
  });

  it('counts a registry package without a version as invalid', () => {
    const result = parse(
      uvLock([
        { name: 'foo', source: `{ registry = "${PYPI_INDEX}" }` },
        root(),
      ])
    );
    expect(result.components).toEqual([]);
    expect(result.skipped.invalid).toBe(1);
  });

  it('refuses a dependency on a package whose name is not a PyPI name (it is hidden, not skipped)', () => {
    rejects(
      uvLock([reg('Keras', '1'), root({ dependencies: [dep('Keras')] })])
    );
  });
});

describe('uv.lock: dependencies must resolve', () => {
  it('refuses a dependency with no package entry', () => {
    rejects(uvLock([root({ dependencies: [dep('ghost')] })]));
    rejects(uvLock([reg('a', '1'), root({ dev: { dev: [dep('ghost')] } })]));
    rejects(
      uvLock([
        reg('a', '1', [dep('ghost')]),
        root({ dependencies: [dep('a')] }),
      ])
    );
  });

  it('refuses a dependency naming a version that is not locked, and one that is not a string', () => {
    rejects(uvLock([reg('a', '1'), root({ dependencies: [dep('a', '2')] })]));
    rejects(
      uvLock([
        reg('a', '1'),
        root({ dependencies: ['{ name = "a", version = 1 }'] }),
      ])
    );
  });

  it('marks every version a name-only dependency may mean, and only the one a versioned entry names', () => {
    const packages = (entry: string) => [
      reg('a', '1'),
      reg('a', '2'),
      root({ dependencies: [entry] }),
    ];
    expect(flags(uvLock(packages(dep('a'))))).toEqual({
      'a@1': 'direct/prod',
      'a@2': 'direct/prod',
    });
    expect(flags(uvLock(packages(dep('a', '2'))))).toEqual({
      'a@1': 'transitive/dev',
      'a@2': 'direct/prod',
    });
  });

  it('refuses dependency fields of the wrong shape', () => {
    const good = [reg('a', '1')];
    rejects(uvLock([...good, root({ extra: 'dependencies = "a"' })]));
    rejects(uvLock([...good, root({ dependencies: ['"a"'] })]));
    rejects(uvLock([...good, root({ dependencies: ['{ version = "1" }'] })]));
    rejects(uvLock([...good, root({ extra: 'optional-dependencies = []' })]));
    rejects(uvLock([...good, root({ extra: 'dev-dependencies = 1' })]));
  });
});

describe('uv.lock: input that is not what uv writes', () => {
  it.each([
    ['not TOML', 'this is not toml'],
    ['a duplicated key', 'version = 1\nversion = 1\n'],
    ['no package list', 'version = 1\n'],
    [
      'a package list that is not a list of tables',
      'version = 1\npackage = [ 1 ]\n',
    ],
    [
      'a package without a name',
      'version = 1\n[[package]]\nsource = { virtual = "." }\n',
    ],
    [
      'a version that is not a string',
      'version = 1\n[[package]]\nname = "a"\nversion = 1\nsource = { virtual = "." }\n',
    ],
    [
      'a manifest that is not a table',
      'version = 1\nmanifest = 1\n[[package]]\nname = "a"\nsource = { virtual = "." }\n',
    ],
    [
      'members that are not a list',
      'version = 1\n[manifest]\nmembers = "a"\n[[package]]\nname = "a"\nsource = { virtual = "." }\n',
    ],
  ])('refuses %s', (_what, text) => {
    rejects(text);
  });

  it('names the file and a fixed kind in an error, never an input value', () => {
    let message = '';
    try {
      parseUvLock('version = 1\nSECRETKEY = 1.5\n');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^uv\.lock is not TOML/);
    expect(message).not.toContain('SECRETKEY');
  });
});

describe('uv.lock: size', () => {
  it('reads a lockfile of 20000 packages (about 20 MiB) in a few seconds at most', () => {
    const wheel = (file: string, tag: string) =>
      `    { url = "${PYTHONHOSTED}/packages/aa/bb/${'c'.repeat(60)}/${file}-1.0-${tag}.whl", hash = "sha256:${'d'.repeat(64)}", size = 1, upload-time = "2026-07-28T13:50:57.239Z" },\n`;
    const parts = ['version = 1\nrevision = 5\n\n'];
    const rootDeps: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const next =
        i + 1 < 20_000
          ? `dependencies = [\n    { name = "pkg-${i + 1}" },\n]\n`
          : '';
      parts.push(
        `[[package]]\nname = "pkg-${i}"\nversion = "1.0"\nsource = { registry = "${PYPI_INDEX}" }\n${next}sdist = { url = "${PYTHONHOSTED}/packages/aa/bb/${'c'.repeat(60)}/pkg_${i}-1.0.tar.gz", hash = "sha256:${'d'.repeat(64)}", size = 1 }\nwheels = [\n${wheel(`pkg_${i}`, 'py3-none-any')}${wheel(`pkg_${i}`, 'cp312-cp312-manylinux_2_17_x86_64')}]\n\n`
      );
      if (i % 400 === 0) rootDeps.push(`    { name = "pkg-${i}" },\n`);
    }
    parts.push(
      `[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { virtual = "." }\ndependencies = [\n${rootDeps.join('')}]\n`
    );
    const text = parts.join('');
    expect(text.length).toBeGreaterThan(15 * 1024 * 1024);

    const started = process.threadCpuUsage();
    const result = parse(text);
    const took = cpuMsSince(started);

    expect(result.components).toHaveLength(20_000);
    expect(took).toBeLessThan(10_000);
  });
});

describe('uv.lock: a url source may carry a subdirectory', () => {
  const withSource = (source: string) =>
    uvLock([
      { name: 'sub', version: '1', source },
      root({ dependencies: [dep('sub')] }),
    ]);

  it('counts a url source with its subdirectory as a tarball, as uv writes it', () => {
    const result = parse(
      withSource(
        '{ url = "https://example.org/archive.tar.gz", subdirectory = "pkgs/sub" }'
      )
    );
    expect(result.components).toEqual([]);
    expect(result.skipped.tarball).toBe(1);
  });

  it.each([
    [
      'a subdirectory that is not a string',
      '{ url = "https://x.example/a.tgz", subdirectory = 1 }',
    ],
    [
      'another key beside a url',
      '{ url = "https://x.example/a.tgz", rev = "abc" }',
    ],
    [
      'two extra keys beside a url',
      '{ url = "https://x.example/a.tgz", subdirectory = "s", rev = "abc" }',
    ],
    [
      'a subdirectory beside a git source',
      '{ git = "https://x.example/r", subdirectory = "s" }',
    ],
    [
      'a subdirectory beside a registry',
      '{ registry = "https://pypi.org/simple", subdirectory = "s" }',
    ],
    [
      'two kinds and a subdirectory',
      '{ url = "https://x.example/a.tgz", git = "https://x.example/r", subdirectory = "s" }',
    ],
    ['a subdirectory and no kind', '{ subdirectory = "s" }'],
  ])('refuses %s', (_what, source) => {
    rejects(withSource(source));
  });
});

describe('uv.lock: dependency groups of the manifest', () => {
  const MANIFEST = `[manifest]
members = [ "member-a" ]

[manifest.dependency-groups]
dev = [
    { name = "pytest", specifier = ">=8" },
]
lint = [
    { name = "ruff" },
]
`;
  const member = {
    name: 'member-a',
    version: '0.1',
    source: '{ virtual = "member-a" }',
    dependencies: [dep('anyio')],
  };

  it('reads a workspace root that is no package: the groups of the manifest are direct, and not production', () => {
    const text = uvLock(
      [
        reg('anyio', '4.0'),
        reg('pytest', '8.0', [dep('anyio')]),
        reg('ruff', '0.5'),
        member,
      ],
      { manifest: MANIFEST }
    );
    expect(flags(text)).toEqual({
      'anyio@4.0': 'direct/prod', // the member needs it, whatever the dev group does too
      'pytest@8.0': 'direct/dev',
      'ruff@0.5': 'direct/dev',
    });
  });

  it('accepts a lockfile with no root package at all when the manifest has groups', () => {
    const text = uvLock([reg('pytest', '8.0'), reg('ruff', '0.5')], {
      manifest:
        '[manifest]\n\n[manifest.dependency-groups]\ndev = [ { name = "pytest" }, { name = "ruff" } ]',
    });
    expect(flags(text)).toEqual({
      'pytest@8.0': 'direct/dev',
      'ruff@0.5': 'direct/dev',
    });
  });

  it('still refuses a lockfile with no root and no groups, and empty groups', () => {
    rejects(uvLock([reg('a', '1')]));
    rejects(
      uvLock([reg('a', '1')], {
        manifest: '[manifest]\n\n[manifest.dependency-groups]\ndev = []',
      })
    );
  });

  it('refuses groups that are not a table, and a group that is not a list', () => {
    const body = [reg('a', '1'), root()];
    rejects(uvLock(body, { manifest: '[manifest]\ndependency-groups = 1' }));
    rejects(
      uvLock(body, {
        manifest: '[manifest]\n[manifest.dependency-groups]\ndev = "a"',
      })
    );
  });

  it('leaves out a group entry that has no package (its marker does not hold here), and keeps the rest', () => {
    const text = uvLock([reg('a', '1'), reg('b', '1'), root()], {
      manifest: `[manifest]
members = [ "app" ]

[manifest.dependency-groups]
dev = [
    { name = "ghost", marker = "python_full_version < '3'" },
    { name = "a" },
]
win = [ { name = "ghost-win", marker = "sys_platform == 'win32'" } ]
`,
    });
    expect(flags(text)).toEqual({
      'a@1': 'direct/dev',
      'b@1': 'transitive/dev',
    });
  });

  it('still refuses a lockfile with no root whose only group entries have no package', () => {
    rejects(
      uvLock([reg('a', '1')], {
        manifest:
          '[manifest]\n[manifest.dependency-groups]\ndev = [ { name = "ghost" } ]',
      })
    );
  });

  it('reads a uv.lock that uv 0.13.7 wrote for a workspace whose group names a package the lock leaves out', () => {
    const text = UV_WORKSPACE_LOCK;
    const result = parse(text);
    expect(result.components).toEqual([]);
    expect(result.skipped.local).toBe(1); // lib-y; the member is the root
  });
});

describe('uv.lock: every dependency is read, reachable or not', () => {
  it.each([
    ['an unreachable package', [reg('orphan', '1', [dep('ghost')]), root()]],
    [
      'the dev group of a package that is not the root',
      [
        reg('a', '1', [], { dev: { dev: [dep('ghost')] } }),
        root({ dependencies: [dep('a')] }),
      ],
    ],
    [
      'the extras of a package nothing reaches',
      [reg('a', '1', [], { optional: { x: [dep('ghost')] } }), root()],
    ],
    [
      'a version that is not locked, in an unreachable package',
      [reg('a', '1'), reg('b', '1', [dep('a', '9')]), root()],
    ],
  ])('refuses a missing entry in %s', (_what, packages) => {
    rejects(uvLock(packages));
  });
});

describe('uv.lock: index URLs are not a way to make the reader slow', () => {
  const slashes = `https://pypi.org/simple${'/'.repeat(200_000)}`;

  it('returns at once for a URL of 200000 slashes, and refuses one longer than 2048 characters', () => {
    const started = process.threadCpuUsage();
    expect(normalizeIndexUrl(slashes)).toBeNull();
    expect(
      normalizeIndexUrl(`https://pypi.org/${'a'.repeat(3000)}`)
    ).toBeNull();
    expect(cpuMsSince(started)).toBeLessThan(100);
  });

  it('reads a URL of 2048 characters, and cuts any number of trailing slashes', () => {
    const exact = `https://x.example/${'a'.repeat(2048 - 'https://x.example/'.length)}`;
    expect(normalizeIndexUrl(exact)).toBe(exact);
    expect(
      normalizeIndexUrl(`https://pypi.org/simple${'/'.repeat(1900)}`)
    ).toBe('https://pypi.org/simple');
  });

  it('counts the packages of such a registry as private, in a short time', () => {
    const text = uvLock([
      reg('lib', '1', undefined, { source: `{ registry = "${slashes}" }` }),
      root({ dependencies: [dep('lib')] }),
    ]);
    const started = process.threadCpuUsage();
    expect(parse(text).skipped.privateRegistry).toBe(1);
    expect(cpuMsSince(started)).toBeLessThan(500);
  });
});

describe('uv.lock: the file name must be the package, whole', () => {
  const FILES = `${PYTHONHOSTED}/packages/aa/bb`;
  const one = (name: string, sdistUrl: string) =>
    uvLock([
      reg(name, '1.0', undefined, { sdistUrl, wheelUrls: [] }),
      root({ dependencies: [dep(name)] }),
    ]);

  it.each([
    ['foo-bar', `${FILES}/foobar-1.0.tar.gz`], // no separator where the name has one
    ['foo', `${FILES}/foo21-1.0.tar.gz`], // the name goes on
    ['foo', `${FILES}/foo_1.0.tar.gz`], // no dash after the name
    ['foo-bar', `${FILES}/foo-1.0.tar.gz`],
  ])('refuses %s with the file %s', (name, url) => {
    rejects(one(name, url));
  });

  it('does not name the package in the message, and says where files must be', () => {
    const secret = 'secretpkg';
    let wrongName = '';
    let wrongHost = '';
    try {
      parseUvLock(one(secret, `${FILES}/other-1.0.tar.gz`));
    } catch (error) {
      wrongName = (error as Error).message;
    }
    try {
      parseUvLock(one(secret, 'https://evil.example/secretpkg-1.0.tar.gz'));
    } catch (error) {
      wrongHost = (error as Error).message;
    }
    expect(wrongName).toMatch(/file of another package/);
    expect(wrongHost).toMatch(
      /files\.pythonhosted\.org, or on the origin of a declared --index-mirror/
    );
    expect(wrongName + wrongHost).not.toContain(secret);
  });
});

describe('uv.lock: a name that many packages depend on is read once', () => {
  it('reads 30000 packages that depend by name on a package with 30000 versions in a short time', () => {
    const count = 30_000;
    const packages = [];
    for (let v = 0; v < count; v++) packages.push(reg('multi', `1.${v}`));
    const rootDeps = [];
    for (let i = 0; i < count; i++) {
      packages.push(reg(`p-${i}`, '1.0', [dep('multi'), dep('multi', '1.3')]));
      rootDeps.push(dep(`p-${i}`));
    }
    packages.push(root({ dependencies: rootDeps }));
    const text = uvLock(packages);

    const started = process.threadCpuUsage();
    const result = parse(text);
    expect(cpuMsSince(started)).toBeLessThan(15000);
    expect(result.components).toHaveLength(2 * count);
  });
});

describe('uv.lock: repeating a name does not multiply the work', () => {
  // Texts of 1 to 2 MB in the four shapes where a group of many packages was walked once per repetition
  const VERSIONS = 8000;
  const REPEATS = 40_000;
  const entry = '    { name = "multi" },\n';
  const multi = Array.from(
    { length: VERSIONS },
    (_, v) =>
      `[[package]]\nname = "multi"\nversion = "1.${v}"\nsource = { registry = "${PYPI_INDEX}" }\n\n`
  ).join('');
  const repeated = entry.repeat(REPEATS);
  const head = 'version = 1\n\n';
  const app = (extra: string) =>
    `[[package]]\nname = "app"\nversion = "0.1"\nsource = { virtual = "." }\n${extra}\n`;

  const shapes: [string, string][] = [
    [
      'the root depends on one name many times',
      `${head}${multi}${app(`dependencies = [\n${repeated}]\n`)}`,
    ],
    [
      'many members depend on one name',
      `${head}[manifest]\nmembers = [\n${Array.from({ length: 8000 }, (_, i) => `    "m-${i}",\n`).join('')}]\n\n${multi}${Array.from(
        { length: 8000 },
        (_, i) =>
          `[[package]]\nname = "m-${i}"\nversion = "0.1"\nsource = { virtual = "m-${i}" }\ndependencies = [\n    { name = "multi" },\n]\n\n`
      ).join('')}`,
    ],
    [
      'a manifest group names one name many times',
      `${head}[manifest]\nmembers = [ "app" ]\n\n[manifest.dependency-groups]\ndev = [\n${repeated}]\n\n${multi}${app('')}`,
    ],
    [
      'members repeats one name',
      `${head}[manifest]\nmembers = [\n${'    "multi",\n'.repeat(REPEATS)}]\n\n${multi}`,
    ],
  ];

  it.each(shapes)('is quick when %s', (_what, text) => {
    expect(text.length).toBeGreaterThan(500_000);
    expect(text.length).toBeLessThan(3_000_000);
    const started = process.threadCpuUsage();
    const result = parse(text);
    expect(cpuMsSince(started)).toBeLessThan(1500);
    expect(result.components.length).toBeGreaterThan(0);
  });
});

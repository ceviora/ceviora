// yarn.lock for a check (ADR-0033 section 3): what yarn 1.22, 3.8 and 4.19 really write (tests/fixtures/yarn-lockfiles,
// made with those versions), what is an error, and that no name of a private package is sent.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockfileError, parseYarnLock } from '@/cli/lib/lockfile.mjs';
import {
  parseYarnLockForCheck,
  registriesFromYarnrc,
} from '@/cli/lib/yarn-lockfile.mjs';

const fixture = (name: string) =>
  readFileSync(
    join(process.cwd(), 'tests/fixtures/yarn-lockfiles', `${name}.lock`),
    'utf8'
  );
type Read = {
  components: { name: string; version: string; direct: boolean }[];
  skipped: Record<string, number>;
};
const read = (content: string, options = {}): Read =>
  parseYarnLockForCheck(content, options);
const names = (r: Read) => r.components.map(c => `${c.name}@${c.version}`);
const direct = (r: Read) =>
  r.components.filter(c => c.direct).map(c => `${c.name}@${c.version}`);
const skipped = (r: Read) =>
  Object.fromEntries(Object.entries(r.skipped).filter(([, n]) => n > 0));
const failure = (content: string) => {
  try {
    read(content);
  } catch (error) {
    expect(error).toBeInstanceOf(LockfileError);
    return (error as Error).message;
  }
  throw new Error('expected a LockfileError');
};

const NODE_GYP = [
  'abbrev@5.0.0',
  'env-paths@2.2.1',
  'exponential-backoff@3.1.3',
  'fdir@6.5.0',
  'graceful-fs@4.2.12',
  'isexe@4.0.0',
  'node-gyp@13.2.0',
  'nopt@10.0.1',
  'picomatch@4.0.7',
  'proc-log@7.0.0',
  'semver@7.8.6',
  'tinyglobby@0.2.17',
  'undici@8.14.1',
  'which@7.0.0',
];
const COMMON = [
  '@types/ms@0.7.34',
  'debug@4.4.3',
  'fsevents@2.3.3',
  'is-number@6.0.0',
  'is-number@7.0.0', // a dependency on a tarball URL of the public registry
  'is-odd@3.0.1',
  'ms@2.0.0', // through the alias old-ms
  'ms@2.1.3',
  'wrappy@1.0.2', // of a workspace
];

// CPU time of this thread: a busy machine makes the wall clock run on
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

describe('lockfiles that yarn wrote', () => {
  it('yarn 1: every package by its real name, and none said to be direct', () => {
    const r = read(fixture('yarn-1.22.22'));
    expect(names(r)).toEqual(COMMON);
    expect(direct(r)).toEqual([]);
    expect(skipped(r)).toEqual({ local: 1 }); // loc@file:./vendor/loc
  });

  it.each([
    ['yarn-3.8.7', 'tar@8.2.1'],
    ['yarn-4.19.0', 'tar@8.2.0'],
  ])(
    '%s: the same, with what the workspaces ask for as direct',
    (name, tar) => {
      const r = read(fixture(name));
      expect(names(r).sort()).toEqual(
        [...COMMON, ...NODE_GYP, 'left-pad@1.3.0', tar].sort()
      );
      // is-number@6.0.0 comes through is-odd; left-pad is patched, and is still left-pad
      expect(direct(r)).toEqual(
        [
          ...COMMON.filter(n => n !== 'is-number@6.0.0'),
          'left-pad@1.3.0',
        ].sort()
      );
      expect(skipped(r)).toEqual({ local: 1 });
    }
  );

  it.each([
    ['resolutions-yarn-1.22.22', [], []],
    [
      'resolutions-yarn-3.8.7',
      ['escape-goat@3.0.0', 'is-odd@3.0.1', 'ms@2.1.3'],
      [],
    ],
    [
      'resolutions-yarn-4.19.0',
      ['escape-goat@3.0.0', 'is-odd@3.0.1', 'ms@2.1.3', 'wrappy@1.0.2'],
      ['wrappy@1.0.2'], // from a catalog
    ],
  ])(
    '%s: a replaced package is the one that is installed, and a header of over 1,024 characters is read',
    (name, asked, more) => {
      const text = fixture(name);
      expect(text.split('\n').some(l => l.length > 1024)).toBe(true);
      const r = read(text);
      expect(names(r)).toEqual([
        'escape-goat@3.0.0', // resolutions: escape-string-regexp -> npm:escape-goat@3.0.0
        'is-number@6.0.0',
        'is-odd@3.0.1',
        'ms@2.1.3',
        ...more,
      ]);
      expect(direct(r)).toEqual(asked);
    }
  );

  it('reads the same with Windows line ends and a byte order mark', () => {
    for (const name of ['yarn-1.22.22', 'yarn-4.19.0']) {
      const text = fixture(name);
      expect(read(`\uFEFF${text.replace(/\n/g, '\r\n')}`)).toEqual(read(text));
    }
  });
});

const V1 = '# yarn lockfile v1\n\n\n';
const classic = (header: string, ...fields: string[]) =>
  `${V1}${header}:\n${fields.map(f => `  ${f}\n`).join('')}`;
const NPM = 'https://registry.npmjs.org';

describe('a classic entry', () => {
  const one = (resolved: string, version = '1.0.0') =>
    read(classic('a@^1.0.0', `version "${version}"`, `resolved "${resolved}"`));

  it.each([
    [`${NPM}/a/-/a-1.0.0.tgz#abc`],
    ['https://registry.yarnpkg.com/a/-/a-1.0.0.tgz'],
    // what old lockfiles hold
    ['http://registry.npmjs.org/a/-/a-1.0.0.tgz#abc'],
  ])('%s is the public package', url => {
    expect(names(one(url))).toEqual(['a@1.0.0']);
  });

  it('is named by what its tarball serves, not by its header', () => {
    expect(names(one(`${NPM}/@s/other/-/other-1.0.0.tgz`))).toEqual([
      '@s/other@1.0.0',
    ]);
  });

  it.each([
    ['https://npm.corp.example/a/-/a-1.0.0.tgz#abc', 'privateRegistry'],
    [
      'http://registry.npmjs.org.evil.example/a/-/a-1.0.0.tgz',
      'privateRegistry',
    ],
    ['https://codeload.github.com/o/a/tar.gz/0123456', 'git'],
    ['git+ssh://git@github.com/o/a.git#0123456', 'git'],
    ['https://github.com/o/a.git#0123456', 'git'],
    ['https://example.test/a.tar.gz', 'tarball'],
    ['a-1.0.0.tgz#abc', 'local'], // an offline mirror
  ])('%s is counted as %s and not sent', (url, kind) => {
    const r = one(url);
    expect(r.components).toEqual([]);
    expect(skipped(r)).toEqual({ [kind]: 1 });
  });

  it('of a declared mirror is sent', () => {
    expect(
      names(
        read(
          classic(
            'a@^1.0.0',
            'version "1.0.0"',
            'resolved "https://npm.corp.example/repo/a/-/a-1.0.0.tgz"'
          ),
          { registryMirrors: ['https://npm.corp.example/repo'] }
        )
      )
    ).toEqual(['a@1.0.0']);
  });

  it('of an excluded scope is not sent', () => {
    const r = read(
      classic(
        '"@corp/a@^1.0.0"',
        'version "1.0.0"',
        `resolved "${NPM}/@corp/a/-/a-1.0.0.tgz"`
      ),
      { excludeScopes: new Set(['@corp']) }
    );
    expect(r.components).toEqual([]);
    expect(skipped(r)).toEqual({ excludedScope: 1 });
  });

  it('whose tarball is of another version is an error', () => {
    expect(() => one(`${NPM}/a/-/a-6.6.6.tgz`)).toThrow(/different versions/);
  });

  it.each([
    ['link:../b', true],
    ['./vendor/b', true],
    ['^1.0.0', false],
    ['npm:c@1.0.0', false],
  ])('with no resolved: "b@%s" is a directory: %s', (range, local) => {
    const text = classic(`"b@${range}"`, 'version "1.0.0"');
    if (local) expect(skipped(read(text))).toEqual({ local: 1 });
    else expect(failure(text)).toMatch(/does not say where/);
  });
});

const berry = (version: number | string, ...entries: string[]) =>
  `# This file is generated\n\n__metadata:\n  version: ${version}\n  cacheKey: 10c0\n\n${entries.join('\n')}`;
const entry = (
  key: string,
  resolution: string,
  version = '1.0.0',
  dependencies: Record<string, string> = {}
) =>
  [
    `"${key}":`,
    `  version: ${version}`,
    `  resolution: "${resolution}"`,
    ...(Object.keys(dependencies).length > 0
      ? [
          '  dependencies:',
          ...Object.entries(dependencies).map(([n, r]) => `    ${n}: "${r}"`),
        ]
      : []),
    '  languageName: node',
    '  linkType: hard',
    '',
  ].join('\n');
const workspace = (dependencies: Record<string, string>) =>
  entry('app@workspace:.', 'app@workspace:.', '0.0.0-use.local', dependencies);
const archive = (url: string) => `::__archiveUrl=${encodeURIComponent(url)}`;

describe('a berry entry', () => {
  it.each([6, 7, 8, 9, 10])('of format version %i is read', v => {
    expect(names(read(berry(v, entry('a@npm:^1', 'a@npm:1.0.0'))))).toEqual([
      'a@1.0.0',
    ]);
  });

  it.each([
    ['4', /yarn 3\.2 or later, which writes the lockfile again/],
    ['5', /yarn 3\.2 or later, which writes the lockfile again/],
    ['11', /a newer yarn needs a newer ceviora CLI/],
    ['10.5', /could not be read/],
    ['""', /could not be read/],
    ['x', /could not be read/],
  ])('of format version %s is an error that says what to do', (v, message) => {
    expect(failure(berry(v, entry('a@npm:^1', 'a@npm:1.0.0')))).toMatch(
      message
    );
  });

  it.each([
    ['portal:../b::locator=app%40workspace%3A.', 'local'],
    ['link:../b::locator=app%40workspace%3A.', 'local'],
    ['https://github.com/o/a.git#commit=0123456', 'git'],
    ['git@github.com:o/a.git#commit=0123456', 'git'],
    ['https://example.test/a.tgz', 'tarball'],
    [
      `npm:1.0.0${archive('https://npm.corp.example/a/-/a-1.0.0.tgz')}`,
      'privateRegistry',
    ],
    [`npm:1.0.0${archive('https://npm.corp.example/dl/a.tgz')}`, 'tarball'],
  ])('a@%s is counted as %s and not sent', (range, kind) => {
    const r = read(berry(10, entry('a@x', `a@${range}`)));
    expect(r.components).toEqual([]);
    expect(skipped(r)).toEqual({ [kind]: 1 });
  });

  it('with an archive URL of the public registry is sent', () => {
    expect(
      names(
        read(
          berry(
            10,
            entry('a@npm:1', `a@npm:1.0.0${archive(`${NPM}/a/-/a-1.0.0.tgz`)}`)
          )
        )
      )
    ).toEqual(['a@1.0.0']);
  });

  it('that patches a private package sends no name', () => {
    const inner = encodeURIComponent(
      `npm:1.0.0${archive('https://npm.corp.example/a/-/a-1.0.0.tgz')}`
    );
    const patch = entry(
      'secret-pkg@patch:x',
      `secret-pkg@patch:secret-pkg@${inner}#./p.patch::version=1.0.0&hash=1`
    );
    const base = entry(
      'secret-pkg@npm:1',
      `secret-pkg@${decodeURIComponent(inner)}`
    );
    const r = read(berry(10, patch, base));
    expect(r.components).toEqual([]);
    expect(skipped(r)).toEqual({ privateRegistry: 1 });
    // of another version than what it patches
    const other = entry(
      'evil@patch:x',
      'evil@patch:evil@npm%3A1.0.0#./p',
      '9.9.9'
    );
    expect(
      failure(berry(10, other, entry('evil@npm:1', 'evil@npm:1.0.0')))
    ).toMatch(/two different versions/);
    // without what it patches it would be in no count
    expect(failure(berry(10, patch))).toMatch(
      /patches a package that is not in/
    );
  });

  it('is not direct when a dependency of a workspace names no entry: then nothing is', () => {
    const a = entry('a@npm:^1', 'a@npm:1.0.0');
    expect(direct(read(berry(10, workspace({ a: 'npm:^1' }), a)))).toEqual([
      'a@1.0.0',
    ]);
    expect(
      direct(read(berry(10, workspace({ a: 'npm:^1', gone: 'npm:^1' }), a)))
    ).toEqual([]);
  });

  it('is not guessed when a range fits none of two entries of the name', () => {
    const two = [
      entry('a@npm:^1', 'a@npm:1.0.0'),
      entry('a@npm:^2', 'a@npm:2.0.0', '2.0.0'),
    ];
    expect(
      direct(read(berry(10, workspace({ a: 'catalog:' }), ...two)))
    ).toEqual([]);
    expect(direct(read(berry(10, workspace({ a: 'npm:^2' }), ...two)))).toEqual(
      ['a@2.0.0']
    );
  });
});

describe('what cannot be read is an error, never a smaller list', () => {
  const good = classic(
    'a@1',
    'version "1.0.0"',
    `resolved "${NPM}/a/-/a-1.0.0.tgz"`
  );
  const b = berry(10, entry('a@npm:^1', 'a@npm:1.0.0'));

  it.each([
    ['nothing', ''],
    ['no format line', 'a@1:\n  version "1.0.0"\n'],
    ['both formats', `${V1}${b}`],
    ['a merge conflict', `${good}<<<<<<< HEAD\n`],
    ['a merge conflict (berry)', `${b}=======\n`],
    ['a tab', good.replace('  version', '\tversion')],
    [
      'an indentation yarn does not use',
      good.replace('  version', '   version'),
    ],
    ['an unknown field', good.replace('  version', '  source "x"\n  version')],
    [
      'an unknown field (berry)',
      b.replace('  linkType', '  origin: x\n  linkType'),
    ],
    [
      'a field twice',
      good.replace('  version', '  version "2.0.0"\n  version'),
    ],
    ['no version', good.replace('  version "1.0.0"\n', '')],
    ['no version (berry)', b.replace('  version: 1.0.0\n', '')],
    ['no resolution', b.replace('  resolution: "a@npm:1.0.0"\n', '')],
    ['two versions', b.replace('a@npm:1.0.0', 'a@npm:6.6.6')],
    [
      'a patch of another version',
      b.replace('a@npm:1.0.0', 'a@patch:a@npm%3A6.6.6#./p.patch'),
    ],
    [
      'a patch without a patch',
      b.replace('a@npm:1.0.0', 'a@patch:a@npm%3A1.0.0'),
    ],
    ['a broken encoding', b.replace('a@npm:1.0.0', 'a@patch:a@npm%3#./p')],
    ['a control character', b.replace('a@npm:1.0.0', 'a@npm:1.0.0\\n')],
    ['an unknown protocol', b.replace('a@npm:1.0.0', 'a@other:1.0.0')],
    ['an unknown binding', b.replace('a@npm:1.0.0', 'a@npm:1.0.0::x=1')],
    ['the same entry twice', `${good}\n${good.slice(V1.length)}`],
    [
      'the same entry twice (berry)',
      `${b}\n${entry('b@npm:^1, a@npm:^1', 'a@npm:1.0.0')}`,
    ],
    ['a header that is not closed', good.replace('a@1:', '"a@1:')],
    ['a broken string', good.replace('"1.0.0"', '"1.0.0')],
    ['a line before any entry', `${V1}  version "1.0.0"\n`],
  ])('%s', (_, text) => {
    expect(text === good || text === b).toBe(false);
    failure(text);
  });

  it('and the message never quotes the file', () => {
    for (const text of [
      `${V1}hunter2-secret\n`,
      `${good}  hunter2-secret\n`,
      b.replace('a@npm:1.0.0', 'hunter2-secret@other:1'),
      b.replace('a@npm:1.0.0', 'a@npm:hunter2-secret'),
    ])
      expect(failure(text)).not.toContain('hunter2');
  });

  it('reads a large lockfile, and hostile lines, in linear time', () => {
    const started = process.threadCpuUsage();
    read(
      `${V1}${Array.from(
        { length: 40_000 },
        (_, i) =>
          `p${i}@^1.0.0, p${i}@~1.0.0:\n  version "1.0.0"\n  resolved "${NPM}/p${i}/-/p${i}-1.0.0.tgz"\n  dependencies:\n    q "^1"\n`
      ).join('\n')}`
    );
    failure(`${V1}${'a, '.repeat(300_000)}\n`);
    failure(berry(10, `"a@npm:1${' '.repeat(900_000)}x":\n`));
    for (const end of ['\\n', '\\u2028', ''])
      failure(
        berry(
          10,
          entry('a@npm:1', `a@https://x.example/${'#'.repeat(500_000)}${end}`)
        ).replace('  version: 1.0.0\n', '')
      );
    expect(cpuMsSince(started)).toBeLessThan(5_000);
  });
});

describe('the registries of a .yarnrc.yml', () => {
  const rc = (text: string, env = {}) => {
    const r = registriesFromYarnrc(text, env);
    return { default: r.defaultRegistry, ...Object.fromEntries(r.scopes) };
  };

  it('are the default one and that of each scope, and nothing else of the file', () => {
    const text = [
      '# comment',
      'nodeLinker: node-modules',
      'npmAuthToken: hunter2',
      'npmRegistryServer: "https://npm.corp.example/repo" # ours',
      'npmScopes:',
      '  Corp:',
      '    npmAlwaysAuth: true',
      '    npmAuthToken: hunter2',
      "    npmRegistryServer: 'https://scoped.corp.example'",
      '  "other":',
      '    npmPublishRegistry: https://publish.example',
      'plugins:',
      '  - path: .yarn/plugins/x.cjs',
      '    spec: "x"',
    ].join('\n');
    expect(rc(text)).toEqual({
      default: 'https://npm.corp.example/repo/',
      '@Corp': 'https://scoped.corp.example/',
    });
    expect(JSON.stringify(rc(text))).not.toContain('hunter2');
  });

  it('are not overlooked when the whole file is indented', () => {
    for (const before of ['', '# ours\n', '---\n', 'a: b\n---\n'])
      for (const text of [
        '  npmRegistryServer: https://npm.corp.example\n',
        ' npmScopes:\n   corp:\n     npmRegistryServer: https://x.example\n',
      ])
        expect(() => rc(before + text)).toThrow(LockfileError);
  });

  it('are read in linear time', () => {
    const started = process.threadCpuUsage();
    for (const end of ['', 'x', '\u2028'])
      try {
        rc(`a:${' '.repeat(500_000)}${end}`);
      } catch (error) {
        expect(error).toBeInstanceOf(LockfileError);
      }
    expect(cpuMsSince(started)).toBeLessThan(2_000);
  });

  it('of a scope that starts with a digit', () => {
    expect(
      rc('npmScopes:\n  3d-org:\n    npmRegistryServer: https://x.example')
    ).toEqual({ default: null, '@3d-org': 'https://x.example/' });
  });

  it('take a value from the environment, and stop when it is not there', () => {
    const line = (v: string) => `npmRegistryServer: "${v}"\n`;
    const env = { R: 'https://a.example' };
    for (const v of [
      '${R}',
      '${R-https://b.example}',
      '${R:-https://b.example}',
    ])
      expect(rc(line(v), env).default).toBe('https://a.example/');
    // yarn may have it from a file of its own: the other value is not taken for it
    for (const v of [
      '${R}',
      '${R-https://b.example}',
      '${R:-https://b.example}',
    ])
      for (const none of [{}, { R: '' }])
        expect(() => rc(line(v), none)).toThrow(
          /^line 1 uses the environment variable R, which is not set/
        );
  });

  it.each([
    ['a flow mapping', 'npmScopes: {corp: {npmRegistryServer: "https://x"}}'],
    ['a flow scope', 'npmScopes:\n  corp: {npmRegistryServer: "https://x"}'],
    ['an anchor', 'npmRegistryServer: &r https://x.example'],
    ['an alias', 'npmScopes:\n  corp: *c'],
    ['a merge key', 'npmScopes:\n  <<: *c'],
    [
      'the wrapped form of a scope',
      'npmScopes:\n  corp:\n    onConflict: extend\n    value:\n      npmRegistryServer: https://x.example',
    ],
    [
      'the wrapped form of all scopes',
      'npmScopes:\n  value:\n    corp:\n      npmRegistryServer: https://x.example',
    ],
    ...[
      'onConflict: extend\nvalue:\n  npmRegistryServer: https://x.example',
      'value:\n  npmScopes:\n    corp:\n      npmRegistryServer: https://x.example\nonConflict: reset',
      '"value":\n  npmRegistryServer: https://x.example',
      'value: {npmRegistryServer: https://x.example}',
    ].map(text => ['the wrapped form of the whole file', text] as const),
    [
      'a scope with its @',
      'npmScopes:\n  "@corp":\n    npmRegistryServer: https://x.example',
    ],
    ['a block scalar', 'npmRegistryServer: >-\n  https://x.example'],
    ['an escaped key', '"npm\\u0052egistryServer": https://x.example'],
    ['a whole flow document', '{npmRegistryServer: "https://x.example"}'],
    [
      'the setting twice',
      'npmRegistryServer: https://a.example\nnpmRegistryServer: https://b.example',
    ],
    ['something that is not a URL', 'npmRegistryServer: hunter2'],
  ])('in %s are an error that does not quote the file', (_, text) => {
    let message = '';
    try {
      rc(text);
    } catch (error) {
      expect(error).toBeInstanceOf(LockfileError);
      message = (error as Error).message;
    }
    expect(message).toMatch(/^line \d+ could not be read\. Write npmRegistry/);
    expect(message).not.toContain('hunter2');
  });
});

describe('real lockfiles of less common projects', () => {
  it('yarn 1: a directory that `resolutions` puts in place of a range', () => {
    const r = read(fixture('directory-yarn-1.22.22'));
    expect(names(r)).toEqual(['ms@2.1.3']);
    expect(skipped(r)).toEqual({ local: 2 });
  });

  it.each(['patches-yarn-3.8.7', 'patches-yarn-4.19.0'])(
    '%s: a patched package, and a patch of a patch, are what they patch',
    name => {
      const r = read(fixture(name));
      expect(r.components).toHaveLength(19);
      expect(skipped(r)).toEqual({});
      expect(direct(r)).toEqual([
        'debug@4.4.3',
        'fsevents@2.3.3',
        'left-pad@1.3.0',
        'ms@2.1.3',
      ]);
    }
  );

  it('a direct dependency on a patch of a package with a tarball URL is direct', () => {
    const inner = `npm:1.0.0${archive(`${NPM}/a/-/a-1.0.0.tgz`)}`;
    const range = `patch:a@${encodeURIComponent(inner)}#./p`;
    const lock = berry(
      10,
      workspace({ a: range }),
      entry(`a@${range}`, `a@${range}::version=1.0.0&hash=1`),
      entry(`a@${inner}`, `a@${inner}`),
      entry('z@npm:^1', 'z@npm:1.0.0')
    );
    expect(direct(read(lock))).toEqual(['a@1.0.0']);
    expect(names(read(lock))).toEqual(['a@1.0.0', 'z@1.0.0']);
  });

  it.each([
    ['express', '3.0.0-rc3', 'express-3.0.0rc3.tgz'],
    ['thirty-two', '0.0.1', 'thirty-two@0.0.1.tgz'],
  ])('yarn 1: the file name of the old %s@%s', (name, version, file) => {
    const text = (f: string) =>
      classic(
        `${name}@*`,
        `version "${version}"`,
        `resolved "${NPM}/${name}/-/${f}"`
      );
    expect(names(read(text(file)))).toEqual([`${name}@${version}`]);
    expect(failure(text(`${name}-9.9.9.tgz`))).toMatch(/different versions/);
  });

  it.each([
    ['4.17.2-1', '4.17.21'],
    ['1.2.3-', '1.2.3'],
    ['1.2.3-4-5', '1.2.345'],
  ])('%s does not pass for the tarball of %s', (version, other) => {
    const url = `${NPM}/x/-/x-${other}.tgz`;
    for (const text of [
      classic('x@*', `version "${version}"`, `resolved "${url}"`),
      berry(10, entry('x@npm:1', `x@npm:${version}${archive(url)}`, version)),
    ])
      expect(failure(text)).toMatch(/different versions/);
  });

  it('a tarball URL with a broken encoding is not a package of the registry', () => {
    const r = read(
      classic('a@1', 'version "1.0.0"', `resolved "${NPM}/%zz/-/a-1.0.0.tgz"`)
    );
    expect(r.components).toEqual([]);
    expect(skipped(r)).toEqual({ privateRegistry: 1 });
  });
});

describe('the reader of ceviora-replay', () => {
  it.each([
    'yarn-1.22.22',
    'resolutions-yarn-1.22.22',
    'directory-yarn-1.22.22',
  ])('%s: names what is installed, as the check does', name => {
    const own = parseYarnLock(fixture(name)) as Read;
    // (it counts a package that is named by its tarball URL instead of naming it)
    expect(names(own)).toEqual(
      names(read(fixture(name))).filter(
        n => name !== 'yarn-1.22.22' || n !== 'is-number@7.0.0'
      )
    );
  });

  it('yarn 1: finds a package that only `resolved` names, also from a mirror', () => {
    const lock = (url: string) =>
      classic('good@^1.0.0', 'version "6.6.6"', `resolved "${url}"`);
    for (const host of [NPM, 'https://nexus.corp.example/repository/npm'])
      expect(
        names(parseYarnLock(lock(`${host}/@s/evil/-/evil-6.6.6.tgz`)) as Read)
      ).toEqual(['@s/evil@6.6.6']);
  });

  it.each(['resolutions-yarn-3.8.7', 'resolutions-yarn-4.19.0'])(
    '%s: does not miss the package of a header over 1,024 characters',
    name => {
      const content = fixture(name);
      expect(content).toMatch(/^\? "/m);
      expect(names(parseYarnLock(content) as Read)).toContain('ms@2.1.3');
    }
  );
});

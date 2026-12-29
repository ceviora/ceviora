import { describe, expect, it } from 'vitest';
import { LockfileError, parsePoetryLock } from '../../../cli/lib/lockfile.mjs';
import { poetryLock } from '../../fixtures/python-lockfiles/builders';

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
  parsePoetryLock(text, options) as {
    components: Component[];
    skipped: Record<string, number>;
  };
const rejects = (text: string, options = {}) =>
  expect(() => parsePoetryLock(text, options)).toThrow(LockfileError);

describe('poetry.lock: what is read', () => {
  it('reads the packages that have no source (PyPI) and sends none as direct', () => {
    const result = parse(
      poetryLock([
        { name: 'certifi', version: '2024.2.2', groups: ['main'] },
        {
          name: 'Zope.Interface',
          version: '6.0',
          groups: ['main'],
          dependencies:
            '"zope.event" = ">=5"\nfoo = {version = ">=1", markers = "python_version < \\"3.9\\""}',
        },
      ])
    );
    expect(result.components).toEqual([
      {
        ecosystem: 'pypi',
        name: 'certifi',
        version: '2024.2.2',
        direct: false,
        dev: false,
      },
      {
        ecosystem: 'pypi',
        name: 'zope-interface',
        version: '6.0',
        direct: false,
        dev: false,
      },
    ]);
    expect(result.skipped).toEqual({
      git: 0,
      tarball: 0,
      local: 0,
      privateRegistry: 0,
      excludedScope: 0,
      invalid: 0,
    });
  });

  it('refuses a lockfile with no [metadata] and one without a lock-version', () => {
    rejects('[[package]]\nname = "a"\nversion = "1"\n');
    rejects(poetryLock([{ name: 'a', version: '1' }], null));
  });

  it.each([['1.0'], ['2.2'], ['3.0'], ['2'], ['']])(
    'refuses lock-version %j',
    v => {
      rejects(poetryLock([{ name: 'a', version: '1' }], v));
    }
  );

  it('refuses a lock-version that is not a string', () => {
    rejects('[metadata]\nlock-version = 2\n');
  });

  it('reads a lockfile with no packages as empty', () => {
    expect(
      parse('package = []\n\n[metadata]\nlock-version = "2.1"\n').components
    ).toEqual([]);
    expect(parse('[metadata]\nlock-version = "2.0"\n').components).toEqual([]);
  });
});

describe('poetry.lock: dev', () => {
  const dev = (lockVersion: string, fields: Record<string, unknown>) =>
    parse(poetryLock([{ name: 'a', version: '1', ...fields }], lockVersion))
      .components[0].dev;

  it.each([
    ['2.1', { groups: ['main', 'dev'] }, false],
    ['2.1', { groups: ['dev'] }, true],
    ['2.1', { groups: ['dev', 'test'] }, true],
    ['2.1', { groups: [] }, false],
    ['2.1', {}, false],
    ['2.1', { category: 'dev' }, false], // 2.1 reads groups, not category
    ['1.1', { category: 'dev' }, true],
    ['1.1', { category: 'main' }, false],
    ['1.1', {}, false],
    ['1.1', { groups: ['dev'] }, false],
    ['2.0', { groups: ['dev'], category: 'dev' }, true],
  ])('lock-version %s with %j: dev %s', (lockVersion, fields, expected) => {
    expect(dev(lockVersion, fields)).toBe(expected);
  });

  it('refuses groups that are not a list of strings', () => {
    rejects(
      poetryLock([{ name: 'a', version: '1' }]).replace(
        'name = "a"',
        'name = "a"\ngroups = "dev"'
      )
    );
    rejects(
      poetryLock([{ name: 'a', version: '1' }]).replace(
        'name = "a"',
        'name = "a"\ngroups = [1]'
      )
    );
  });

  it('reads a lock-version 1.1 file with its [metadata.files] table of quoted keys', () => {
    const text = poetryLock(
      [{ name: 'zope.interface', version: '6.0', category: 'main' }],
      '1.1'
    );
    expect(text).toContain('[metadata.files]');
    expect(parse(text).components.map(c => c.name)).toEqual(['zope-interface']);
  });
});

describe('poetry.lock: the source decides what is sent', () => {
  const withSource = (source: string[] | undefined) =>
    parse(poetryLock([{ name: 'a', version: '1', source }]));

  it('sends a legacy source that is the public index or a declared mirror', () => {
    const corp = [
      'type = "legacy"',
      'url = "https://nexus.corp.example/simple/"',
      'reference = "corp"',
    ];
    expect(withSource(corp).components).toEqual([]);
    expect(withSource(corp).skipped.privateRegistry).toBe(1);
    expect(
      parse(poetryLock([{ name: 'a', version: '1', source: corp }]), {
        indexMirrors: ['https://nexus.corp.example/simple'],
      }).components
    ).toHaveLength(1);
    expect(
      withSource([
        'type = "legacy"',
        'url = "https://pypi.org/simple/"',
        'reference = "pypi"',
      ]).components
    ).toHaveLength(1);
  });

  it.each([
    [
      'legacy with credentials',
      ['type = "legacy"', 'url = "https://u:hunter2@pypi.org/simple"'],
      'privateRegistry',
    ],
    [
      'legacy with a look-alike host',
      ['type = "legacy"', 'url = "https://pypi.org.evil.example/simple"'],
      'privateRegistry',
    ],
    ['legacy with no url', ['type = "legacy"'], 'privateRegistry'],
    [
      'legacy with a url that is not a string',
      ['type = "legacy"', 'url = 1'],
      'privateRegistry',
    ],
    [
      'git',
      [
        'type = "git"',
        'url = "https://github.com/o/r.git"',
        'reference = "main"',
        'resolved_reference = "abc"',
      ],
      'git',
    ],
    [
      'url',
      ['type = "url"', 'url = "https://x.example/a-1.tar.gz"'],
      'tarball',
    ],
    [
      'directory',
      ['type = "directory"', 'url = "../a"', 'develop = true'],
      'local',
    ],
    ['file', ['type = "file"', 'url = "../a-1.tar.gz"'], 'local'],
  ])('does not send a package from a %s source', (_what, source, counter) => {
    const result = withSource(source);
    expect(result.components).toEqual([]);
    expect(result.skipped[counter]).toBe(1);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it.each([
    ['a type nobody knows', ['type = "s3"', 'url = "https://x.example"']],
    ['no type', ['url = "https://x.example"']],
    ['a type that is not a string', ['type = 1']],
    ['an empty table', []],
  ])('refuses a source with %s', (_what, source) => {
    rejects(poetryLock([{ name: 'a', version: '1', source }]));
  });

  it('refuses a source that is not a table', () => {
    rejects(
      poetryLock([{ name: 'a', version: '1' }]).replace(
        'name = "a"',
        'name = "a"\nsource = "x"'
      )
    );
  });
});

describe('poetry.lock: names and versions', () => {
  const sent = (name: string, version: string | undefined) =>
    parse(poetryLock([{ name, version }]));

  it.each([
    ['the Kelvin sign', 'Keras', '1.0'],
    ['a name with a space', 'foo bar', '1.0'],
    ['a name of 513 characters', 'a'.repeat(513), '1.0'],
    ['a version with a space', 'foo', '1.0 '],
    ['a version of 257 characters', 'foo', '1'.repeat(257)],
    ['no version', 'foo', undefined],
  ])('does not send %s', (_what, name, version) => {
    const result = sent(name, version);
    expect(result.components).toEqual([]);
    expect(result.skipped.invalid).toBe(1);
  });

  it('sends the epoch and local parts of a version', () => {
    expect(sent('foo', '1!2.0+cu118').components[0].version).toBe(
      '1!2.0+cu118'
    );
  });

  it('refuses a package without a name, and an entry that is not a table', () => {
    rejects('[[package]]\nversion = "1"\n\n[metadata]\nlock-version = "2.1"\n');
    rejects('package = [1]\n\n[metadata]\nlock-version = "2.1"\n');
    rejects('package = "x"\n\n[metadata]\nlock-version = "2.1"\n');
  });

  it('reports one name and version once', () => {
    expect(
      parse(
        poetryLock([
          { name: 'a', version: '1' },
          { name: 'A', version: '1', groups: ['dev'] },
        ])
      ).components
    ).toHaveLength(1);
  });
});

describe('poetry.lock: input that is not what Poetry writes', () => {
  it.each([
    ['not TOML', 'nope'],
    ['a duplicated table', '[metadata]\nlock-version = "2.1"\n[metadata]\n'],
    ['a float', '[metadata]\nlock-version = "2.1"\nx = 1.5\n'],
    ['a date', '[metadata]\nlock-version = "2.1"\nx = 1979-05-27\n'],
  ])('refuses %s', (_what, text) => {
    rejects(text);
  });

  it('names the file in an error', () => {
    expect(() => parsePoetryLock('nope')).toThrow(/^poetry\.lock is not TOML/);
  });
});

describe('poetry.lock: one package listed twice', () => {
  it.each([[['main', 'dev']], [['dev', 'main']]])(
    'is production when any listing is (%j)',
    order => {
      const text = poetryLock(
        order.map(group => ({ name: 'dup', version: '1', groups: [group] }))
      );
      const result = parse(text);
      expect(result.components).toHaveLength(1);
      expect(result.components[0].dev).toBe(false);
    }
  );

  it('is dev when every listing is', () => {
    const text = poetryLock([
      { name: 'dup', version: '1', groups: ['dev'] },
      { name: 'dup', version: '1', groups: ['test'] },
    ]);
    expect(parse(text).components[0].dev).toBe(true);
  });

  it('counts a legacy source with a URL of 200000 slashes as private, in a short time', () => {
    const url = `https://pypi.org/simple${'/'.repeat(200_000)}`;
    const started = process.threadCpuUsage();
    const result = parse(
      poetryLock([
        {
          name: 'a',
          version: '1',
          source: ['type = "legacy"', `url = "${url}"`],
        },
      ])
    );
    expect(cpuMsSince(started)).toBeLessThan(500);
    expect(result.skipped.privateRegistry).toBe(1);
    expect(result.components).toEqual([]);
  });

  it('refuses an --index-mirror with only a user name', () => {
    rejects(poetryLock([{ name: 'a', version: '1' }]), {
      indexMirrors: ['https://tok@x.example/simple'],
    });
  });
});
